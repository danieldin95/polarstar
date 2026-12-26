// Exercise the production dashboard client without a browser or server.
import assert from "node:assert/strict";
import {describe} from "../lib/describe.mjs";

describe({
    title: "Dashboard 并发版本条件",
    requires: "Node.js 22+，使用本地 ClusterApi 和模拟 AJAX，无需服务器。",
    inputs: "资源 lab、版本 etag-1 和不带版本的对照请求。",
    steps: [
        "调用更新、删除、续期和重试方法，检查带版本请求的 If-Match 头。",
        "修改归属和可见性，检查 JSON 中的 version，并重复不带版本的调用。",
    ],
    expected: "传入版本时条件与请求一致，未传时不发送 If-Match 或 version。",
});

const {ClusterApi} = await import("../../pkg/http/static/js/api/clusterapi.js");

let request;
globalThis.$ = {
    ajax(options) {
        request = options;
        return {done() { return this; }, fail() {}};
    },
};

const api = new ClusterApi({});
const callbacks = [() => {}, () => {}];
for (const [method, args] of [
    ["deleteNetwork", ["lab", "PolarStar", ...callbacks, false]],
    ["updateNetwork", ["lab", {nodes: ["a"]}, ...callbacks]],
    ["deleteEnvironment", ["lab", ...callbacks]],
    ["deleteEnvironmentDeployment", ["lab", "run", ...callbacks]],
    ["renewEnvironmentDeployment", ["lab", "run", "2d", ...callbacks]],
    ["retryEnvironmentDeployment", ["lab", "run", ...callbacks]],
    ["retryEnvironment", ["lab", ...callbacks]],
]) {
    api[method](...args, "etag-1");
    assert.equal(request.headers["If-Match"], '"etag-1"', method);
    api[method](...args);
    assert.equal(request.headers?.["If-Match"], undefined, method);
}

for (const [method, args] of [
    ["setInstanceOwner", ["uuid", "a", "alice", false, "bob"]],
    ["setResourceOwner", ["network", "net", "a", "alice", false, "bob"]],
    ["setEnvironmentVisibility", ["lab", "run", false, "bob"]],
]) {
    api[method](...args, ...callbacks, "etag-1");
    assert.equal(JSON.parse(request.data).version, "etag-1", method);
    api[method](...args, ...callbacks);
    assert.equal(JSON.parse(request.data).version, undefined, method);
}
console.log("PASS dashboard sends conditional writes and supports unversioned resources");
