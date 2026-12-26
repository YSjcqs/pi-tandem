import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "tandem-wire-"));

const { createTraeFetch } = await import("../src/connectors/trae/wire.ts");

const credential = {
  accountId: "w1", label: "W", accessToken: "eyJhbGciOiJSUzI1NiJ9.fixture.sig",
  source: "desktop", extra: { deviceId: "d1" },
};

function stubFetch(response) {
  const original = globalThis.fetch;
  let called = 0;
  globalThis.fetch = async () => { called += 1; return response; };
  return { restore: () => { globalThis.fetch = original; }, calls: () => called };
}

const openaiPayload = {
  model: "glm-5.3-flash",
  messages: [{ role: "user", content: "hi" }],
  stream: true,
};

async function callFetch(response) {
  const stub = stubFetch(response);
  try {
    const fetchImpl = createTraeFetch(credential, {});
    return await fetchImpl("https://trae-api-cn.mchost.guru/chat/completions", {
      method: "POST", headers: {}, body: JSON.stringify(openaiPayload),
    });
  } finally {
    stub.restore();
  }
}

test("trae wire: 403 + 4011/access_rejected 映射成 429（不误报密钥无效）", async () => {
  for (const body of ['{"code":4011,"message":"access_rejected [U002]"}', '{"message":"access_rejected"}']) {
    const res = await callFetch(new Response(body, { status: 403 }));
    assert.equal(res.status, 429, `body=${body}`);
  }
  const ordinary = await callFetch(new Response('{"code":4001,"message":"bad request"}', { status: 403 }));
  assert.equal(ordinary.status, 403, "普通 403 保持原样");
});

test("trae wire: 白名单外目标不发起请求", async () => {
  const stub = stubFetch(new Response("{}", { status: 200 }));
  try {
    const fetchImpl = createTraeFetch(credential, {});
    const res = await fetchImpl("https://evil.example/chat/completions", {
      method: "POST", headers: {}, body: JSON.stringify(openaiPayload),
    });
    assert.equal(res.status, 400);
    assert.equal(stub.calls(), 0, "白名单拒绝时绝不能发请求");
  } finally {
    stub.restore();
  }
});

test("trae wire: 空流不再伪装成成功的空回复", async () => {
  const stub = stubFetch(new Response(new ReadableStream({ start(c) { c.close(); } }), {
    status: 200, headers: { "content-type": "text/event-stream" },
  }));
  try {
    const fetchImpl = createTraeFetch(credential, {});
    const res = await fetchImpl("https://trae-api-cn.mchost.guru/chat/completions", {
      method: "POST", headers: {}, body: JSON.stringify(openaiPayload),
    });
    assert.equal(res.status, 502, "空流必须明确报错");
  } finally {
    stub.restore();
  }
});

test("trae wire: 非 JSON 请求体返回 400", async () => {
  const stub = stubFetch(new Response("{}", { status: 200 }));
  try {
    const fetchImpl = createTraeFetch(credential, {});
    const res = await fetchImpl("https://trae-api-cn.mchost.guru/chat/completions", {
      method: "POST", headers: {}, body: "not json",
    });
    assert.equal(res.status, 400);
    assert.equal(stub.calls(), 0);
  } finally {
    stub.restore();
  }
});

test("trae wire: 上游错误体里的 token 不进 error.message", async () => {
  const stub = stubFetch(new Response('Authorization: Cloud-IDE-JWT ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef bad', { status: 400 }));
  try {
    const fetchImpl = createTraeFetch(credential, {});
    const res = await fetchImpl("https://trae-api-cn.mchost.guru/chat/completions", {
      method: "POST", headers: {}, body: JSON.stringify(openaiPayload),
    });
    const body = await res.text();
    assert.equal(body.includes("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef"), false, "错误体必须脱敏");
    assert.match(body, /redacted/u);
  } finally {
    stub.restore();
  }
});
