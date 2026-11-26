/**
 * functions/_storage.ts 直测：桶根顶层目录（STORAGE_PREFIX）。
 *
 * 要点：所有逻辑 key 在进入 R2 前加 `${STORAGE_PREFIX}/`，返回对象的 key 剥回逻辑形态，
 * 因此业务代码和 WebDAV 客户端看到的路径不变，桶内却统一收在一个目录下。
 */
import {
  DEFAULT_STORAGE_PREFIX,
  getBucket,
  prefixBucket,
  storagePrefix,
} from "../../../functions/_storage";
import { onRequest } from "../../../functions/webdav/protocol";
import { InMemoryBucket, basicAuthHeader, makeContext } from "../testInMemoryBucket";

const HOST = "http://drive.example.com";
const AUTH = basicAuthHeader("user", "pass");

function makeWebDavEnv(bucket: InMemoryBucket, extra: Record<string, unknown> = {}) {
  return {
    BUCKET: bucket.asBucket(),
    WEBDAV_USERNAME: "user",
    WEBDAV_PASSWORD: "pass",
    ...extra,
  };
}

function req(path: string, method: string, headers?: Record<string, string>, body?: BodyInit) {
  return new Request(`${HOST}${path}`, { method, headers, body });
}

describe("storagePrefix", () => {
  test("未配置时用默认目录 davflare/", () => {
    expect(DEFAULT_STORAGE_PREFIX).toBe("davflare");
    expect(storagePrefix({ BUCKET: {} as R2Bucket })).toBe("davflare/");
  });

  test("自定义值归一化：去首尾斜杠、补尾斜杠", () => {
    expect(storagePrefix({ BUCKET: {} as R2Bucket, STORAGE_PREFIX: "mydrive" })).toBe("mydrive/");
    expect(storagePrefix({ BUCKET: {} as R2Bucket, STORAGE_PREFIX: "/a/b/" })).toBe("a/b/");
    expect(storagePrefix({ BUCKET: {} as R2Bucket, STORAGE_PREFIX: "  x  " })).toBe("x/");
  });

  test("空串 = 关闭，直接落在桶根", () => {
    expect(storagePrefix({ BUCKET: {} as R2Bucket, STORAGE_PREFIX: "" })).toBe("");
    expect(storagePrefix({ BUCKET: {} as R2Bucket, STORAGE_PREFIX: "  " })).toBe("");
  });
});

describe("prefixBucket", () => {
  test("前缀关闭时原样返回，不做包装", () => {
    const mem = new InMemoryBucket();
    expect(prefixBucket(mem.asBucket(), "")).toBe(mem.asBucket() as unknown);
  });

  test("BUCKET 未绑定时保持 undefined（setup 自检要靠它判红）", () => {
    expect(prefixBucket(undefined as unknown as R2Bucket, "davflare/")).toBeUndefined();
  });

  test("put/get/head/delete 都落在前缀下，返回的 key 是逻辑 key", async () => {
    const mem = new InMemoryBucket();
    const bucket = getBucket({ BUCKET: mem.asBucket() });

    const put = await bucket.put("notes/a.md", "hello", {
      httpMetadata: { contentType: "text/markdown" },
    });
    expect(put.key).toBe("notes/a.md");
    expect(mem.rawText("davflare/notes/a.md")).toBe("hello");
    expect(mem.has("notes/a.md")).toBe(false);

    const head = await bucket.head("notes/a.md");
    expect(head?.key).toBe("notes/a.md");
    expect(head?.size).toBe(5);

    const object = await bucket.get("notes/a.md");
    expect(object?.key).toBe("notes/a.md");
    expect(await object!.text()).toBe("hello");

    expect(await bucket.head("missing.md")).toBeNull();

    await bucket.delete("notes/a.md");
    expect(mem.has("davflare/notes/a.md")).toBe(false);
  });

  test("delete 数组逐个加前缀", async () => {
    const mem = new InMemoryBucket();
    mem.seed([
      { key: "davflare/a.txt", body: "a" },
      { key: "davflare/b.txt", body: "b" },
      { key: "c.txt", body: "c" },
    ]);
    const bucket = getBucket({ BUCKET: mem.asBucket() });

    await bucket.delete(["a.txt", "b.txt"]);
    expect(mem.has("davflare/a.txt")).toBe(false);
    expect(mem.has("davflare/b.txt")).toBe(false);
    // 前缀外的对象不受影响
    expect(mem.has("c.txt")).toBe(true);
  });

  test("list 只看到前缀内对象，且 key 是逻辑 key", async () => {
    const mem = new InMemoryBucket();
    mem.seed([
      { key: "davflare/docs/a.txt", body: "a" },
      { key: "davflare/docs/b.txt", body: "b" },
      { key: "davflare/other/c.txt", body: "c" },
      // 前缀外的旧对象：属于被隔离的根目录，不该出现在盘里
      { key: "docs/legacy.txt", body: "legacy" },
    ]);
    const bucket = getBucket({ BUCKET: mem.asBucket() });

    const all = await bucket.list();
    expect(all.objects.map((object) => object.key).sort()).toEqual([
      "docs/a.txt",
      "docs/b.txt",
      "other/c.txt",
    ]);

    const docs = await bucket.list({ prefix: "docs/" });
    expect(docs.objects.map((object) => object.key).sort()).toEqual([
      "docs/a.txt",
      "docs/b.txt",
    ]);

    // 目录标记同样剥回逻辑前缀
    const top = await bucket.list({ delimiter: "/" });
    expect(top.delimitedPrefixes.sort()).toEqual(["docs/", "other/"]);
  });

  test("分片上传：create/resume/complete 用同一前缀", async () => {
    const mem = new InMemoryBucket();
    const bucket = getBucket({ BUCKET: mem.asBucket() });

    const upload = await bucket.createMultipartUpload("big.bin");
    expect(upload.key).toBe("big.bin");

    const part = await upload.uploadPart(1, new Uint8Array([1, 2, 3]));
    const done = await upload.complete([part]);
    expect(done.key).toBe("big.bin");
    expect(mem.has("davflare/big.bin")).toBe(true);

    const resumed = bucket.resumeMultipartUpload("other.bin", "some-id");
    expect(resumed.key).toBe("other.bin");
  });
});

describe("WebDAV 全链路", () => {
  test("PUT 落在 davflare/ 下，GET / PROPFIND 看到的仍是逻辑路径", async () => {
    const mem = new InMemoryBucket();
    const env = makeWebDavEnv(mem);

    const mkcol = await onRequest(
      makeContext(req("/webdav/notes/", "MKCOL", { Authorization: AUTH }), env)
    );
    expect(mkcol.status).toBeLessThan(300);

    const put = await onRequest(
      makeContext(req("/webdav/notes/a.md", "PUT", { Authorization: AUTH }, "hello"), env)
    );
    expect(put.status).toBeLessThan(300);

    // 物理落点
    expect(mem.rawText("davflare/notes/a.md")).toBe("hello");
    expect(mem.has("notes/a.md")).toBe(false);

    const get = await onRequest(
      makeContext(req("/webdav/notes/a.md", "GET", { Authorization: AUTH }), env)
    );
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("hello");

    const propfind = await onRequest(
      makeContext(
        req("/webdav/notes/", "PROPFIND", { Authorization: AUTH, Depth: "1" }),
        env
      )
    );
    expect(propfind.status).toBe(207);
    const xml = await propfind.text();
    expect(xml).toContain("/webdav/notes/a.md");
    expect(xml).not.toContain("davflare/");
  });
});
