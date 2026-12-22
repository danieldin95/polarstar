// Exercise the production dashboard client without a browser or server.
import assert from "node:assert/strict";
import {ClusterApi} from "../../pkg/http/static/js/api/clusterapi.js";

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
