"use strict";

const assert = require("node:assert/strict");
const { browserEndpointMatches, browserIdentityMatches, hostIdentityMatches } = require("./portable-stop-policy.cjs");

const root = "E:\\portable";
const entry = "E:\\portable\\dist\\src\\host\\main.js";
const hostInfo = { ExecutablePath: "E:\\portable\\runtime\\node\\node.exe", CommandLine: `"E:\\portable\\runtime\\node\\node.exe" E:\\portable\\scripts\\run-host.cjs ${entry} --host 127.0.0.1` };
const hostMetadata = { root, entry, processIdentity: { executablePath: hostInfo.ExecutablePath, commandLine: hostInfo.CommandLine } };
assert.equal(hostIdentityMatches(hostMetadata, hostInfo), true);
assert.equal(hostIdentityMatches(hostMetadata, undefined), false);
assert.equal(hostIdentityMatches(hostMetadata, { ...hostInfo, CommandLine: hostInfo.CommandLine.replace("127.0.0.1", "127.0.0.2") }), false);
assert.equal(hostIdentityMatches(hostMetadata, { ...hostInfo, ExecutablePath: "C:\\Windows\\System32\\node.exe" }), false);

const profile = "E:\\portable\\run\\manage-profile";
const browserInfo = { ExecutablePath: "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe", CommandLine: `"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe" --user-data-dir=${profile} --remote-debugging-port=1234` };
const browserMetadata = { profile, identity: { executablePath: browserInfo.ExecutablePath, commandLine: browserInfo.CommandLine }, endpoint: { port: 1234, browserPath: "/devtools/browser/abc", browserWebSocketUrl: "ws://127.0.0.1:1234/devtools/browser/abc" } };
assert.equal(browserIdentityMatches(browserMetadata, browserInfo, profile), true);
assert.equal(browserIdentityMatches(browserMetadata, undefined, profile), false);
assert.equal(browserIdentityMatches(browserMetadata, { ...browserInfo, CommandLine: browserInfo.CommandLine.replace("1234", "4321") }, profile), false);
assert.equal(browserIdentityMatches(browserMetadata, browserInfo, "E:\\portable\\run\\other-profile"), false);
assert.equal(browserEndpointMatches(browserMetadata, { ...browserMetadata.endpoint }, profile), true);
assert.equal(browserEndpointMatches(browserMetadata, { ...browserMetadata.endpoint, port: 4321 }, profile), false);
assert.equal(browserEndpointMatches(browserMetadata, browserMetadata.endpoint, "E:\\portable\\run\\other-profile"), false);

console.log("portable-stop-policy mock: positive identity/endpoint and negative PID reuse, port reuse, profile mismatch cases passed");
