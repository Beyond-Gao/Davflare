/**
 * 桶根顶层目录。
 *
 * R2 本身没有"根"的概念，所有 key 都是平铺的。这里用一个可配置前缀把整个盘关进
 * 一个目录里：进入 R2 前统一加 `${STORAGE_PREFIX}/`，从 R2 出来的 key 统一剥掉，
 * 业务代码只看得到逻辑路径（和插件/WebDAV 客户端看到的完全一致）。
 *
 * 配置：wrangler.toml 的 [vars].STORAGE_PREFIX（或 Pages 控制台环境变量）。
 * 留空字符串 = 关闭，直接落在桶根。
 */
export const DEFAULT_STORAGE_PREFIX = "davflare";

export type StorageEnv = {
  BUCKET: R2Bucket;
  STORAGE_PREFIX?: string;
};

/** 归一化成 `davflare/` 这种带尾斜杠的形态；关闭时返回空串。 */
export function storagePrefix(env: StorageEnv): string {
  const raw = String(env.STORAGE_PREFIX ?? DEFAULT_STORAGE_PREFIX)
    .trim()
    .replace(/^\/+|\/+$/g, "");
  return raw ? `${raw}/` : "";
}

/** 唯一的取桶入口：任何直接用 env.BUCKET 的地方都换成它。 */
export function getBucket(env: StorageEnv): R2Bucket {
  return prefixBucket(env.BUCKET, storagePrefix(env));
}

/**
 * 同一个对象换个 key 对外暴露（R2 返回的 key 是物理 key，业务代码要的是逻辑 key）。
 * 用 Proxy 是为了不破坏 R2Object 上的方法（writeHttpMetadata 之类内部绑定 this）。
 */
function rebind<T extends object>(target: T, key: string): T {
  return new Proxy(target, {
    get(obj, prop) {
      if (prop === "key") return key;
      const value = Reflect.get(obj, prop, obj);
      return typeof value === "function" ? value.bind(obj) : value;
    },
  }) as T;
}

/** 分片句柄：complete() 返回的对象也要换成逻辑 key。 */
function rebindUpload(upload: R2MultipartUpload, key: string): R2MultipartUpload {
  return {
    key,
    uploadId: upload.uploadId,
    uploadPart: (partNumber: number, value: any) =>
      upload.uploadPart(partNumber, value),
    abort: () => upload.abort(),
    complete: async (parts: R2UploadedPart[]) =>
      rebind(await upload.complete(parts), key),
  } as R2MultipartUpload;
}

/** 给一个桶套上前缀。所有读写/列举/分片都走这里，业务侧零改动。 */
export function prefixBucket(bucket: R2Bucket, prefix: string): R2Bucket {
  // 前缀关闭，或 BUCKET 根本没绑定（setup 自检要能照原样看到"没桶"）：原样返回。
  if (!prefix || !bucket) return bucket;

  const add = (key: string) => `${prefix}${key}`;
  const strip = (key: string) =>
    key.startsWith(prefix) ? key.slice(prefix.length) : key;

  const wrapped = {
    head: async (key: string) => {
      const object = await bucket.head(add(key));
      return object ? rebind(object, key) : null;
    },

    get: async (key: string, options?: any) => {
      const object = await bucket.get(add(key), options);
      return object ? rebind(object, key) : null;
    },

    put: async (key: string, value: any, options?: any) => {
      const object = (await bucket.put(add(key), value, options)) as
        | R2Object
        | null;
      return object ? rebind(object, key) : object;
    },

    delete: async (keys: string | string[]) => {
      await bucket.delete(Array.isArray(keys) ? keys.map(add) : add(keys));
    },

    list: async (options?: any) => {
      const listing = await bucket.list({
        ...options,
        prefix: options?.prefix ? add(options.prefix) : prefix,
      });
      return {
        objects: listing.objects.map((object) => rebind(object, strip(object.key))),
        delimitedPrefixes: listing.delimitedPrefixes.map(strip),
        truncated: listing.truncated,
        ...(listing.truncated ? { cursor: listing.cursor } : {}),
      } as R2Objects;
    },

    createMultipartUpload: async (key: string, options?: any) => {
      const upload = await bucket.createMultipartUpload(add(key), options);
      return rebindUpload(upload, key);
    },

    resumeMultipartUpload: (key: string, uploadId: string) => {
      const upload = bucket.resumeMultipartUpload(add(key), uploadId);
      return rebindUpload(upload, key);
    },
  };

  return wrapped as unknown as R2Bucket;
}
