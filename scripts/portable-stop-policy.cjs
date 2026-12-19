"use strict";

function normalizePath(value) {
  return typeof value === "string" ? value.replace(/[\\/]+/gu, "\\").replace(/\\$/u, "").toLowerCase() : "";
}

function normalizeCommandLine(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/gu, " ").toLowerCase() : "";
}

function sameEndpoint(left, right) {
  return Boolean(left && right)
    && Number(left.port) === Number(right.port)
    && left.browserPath === right.browserPath
    && left.browserWebSocketUrl === right.browserWebSocketUrl;
}

function hostIdentityMatches(metadata, info) {
  const identity = metadata?.processIdentity;
  if (!identity || !info) return false;
  if (normalizePath(info.ExecutablePath) !== normalizePath(identity.executablePath)) return false;
  if (normalizeCommandLine(info.CommandLine) !== normalizeCommandLine(identity.commandLine)) return false;
  const command = normalizeCommandLine(info.CommandLine);
  return command.includes(normalizePath(metadata.root)) && command.includes(normalizePath(metadata.entry));
}

function browserIdentityMatches(metadata, info, expectedProfile) {
  const identity = metadata?.identity;
  if (!identity || !info) return false;
  if (normalizePath(metadata.profile) !== normalizePath(expectedProfile)) return false;
  if (normalizePath(info.ExecutablePath) !== normalizePath(identity.executablePath)) return false;
  if (normalizeCommandLine(info.CommandLine) !== normalizeCommandLine(identity.commandLine)) return false;
  const command = normalizeCommandLine(info.CommandLine);
  return command.includes(`--user-data-dir=${normalizePath(expectedProfile)}`);
}

function browserEndpointMatches(metadata, currentEndpoint, expectedProfile) {
  return normalizePath(metadata?.profile) === normalizePath(expectedProfile)
    && sameEndpoint(metadata?.endpoint, currentEndpoint);
}

module.exports = { sameEndpoint, hostIdentityMatches, browserIdentityMatches, browserEndpointMatches };
