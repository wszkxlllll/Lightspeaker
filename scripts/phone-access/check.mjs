import { createPrivateKey, X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";

const args = parseArgs(process.argv.slice(2));
if (args.fromEnv) {
  args.cert = process.env.LIGHTSPEAKER_TLS_CERT;
  args.key = process.env.LIGHTSPEAKER_TLS_KEY;
}
if (args.help || args.cert === undefined || args.host === undefined) {
  process.stdout.write("用法：node scripts/phone-access/check.mjs --cert <证书.pem> --host <手机访问的IP或主机名> [--key <私钥.pem>]\n");
  process.exit(args.help ? 0 : 2);
}

try {
  const certificateBytes = readRegularFile(args.cert, "证书");
  let certificate;
  try { certificate = new X509Certificate(certificateBytes); } catch { throw new Error("证书无法解析"); }
  const hostname = stripBrackets(args.host);
  const validFrom = Date.parse(certificate.validFrom);
  const validTo = Date.parse(certificate.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || Date.now() < validFrom || Date.now() > validTo) {
    throw new Error("证书当前不在有效期内");
  }
  if (!certificate.checkHost(hostname)) throw new Error("证书 SAN 不包含手机实际访问的主机名或 IP");
  if (args.key !== undefined) {
    let key;
    try { key = createPrivateKey(readRegularFile(args.key, "私钥")); } catch { throw new Error("私钥无法解析"); }
    try {
      if (!certificate.checkPrivateKey(key)) throw new Error("私钥与证书不匹配");
    } catch (error) {
      if (error instanceof Error && error.message === "私钥与证书不匹配") throw error;
      throw new Error("无法核对私钥与证书");
    }
  }
  process.stdout.write(JSON.stringify({
    ok: true,
    host: hostname,
    ipVersion: isIP(hostname) || undefined,
    fingerprint256: certificate.fingerprint256,
    validFrom: certificate.validFrom,
    validTo: certificate.validTo,
    selfSigned: certificate.subject === certificate.issuer,
    keyChecked: args.key !== undefined,
  }, null, 2) + "\n");
} catch (error) {
  process.stderr.write(`证书检查失败：${error instanceof Error ? error.message : "无法读取证书"}\n`);
  process.exitCode = 1;
}

function parseArgs(values) {
  const result = {};
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === "--help" || value === "-h") { result.help = true; continue; }
    if (value === "--from-env") { result.fromEnv = true; continue; }
    if (!value?.startsWith("--")) throw new Error("参数必须使用 --name value 形式");
    const name = value.slice(2);
    const next = values[index + 1];
    if (!next || next.startsWith("--")) throw new Error(`参数 ${name} 缺少值`);
    result[name] = next;
    index += 1;
  }
  return result;
}

function readRegularFile(filePath, label) {
  try {
    const absolute = resolve(filePath);
    const stat = lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0 || stat.size > 4 * 1024 * 1024) {
      throw new Error("not a bounded regular file");
    }
    return readFileSync(absolute);
  } catch {
    throw new Error(`${label}不可读，或不是 4 MiB 以内的普通文件`);
  }
}

function stripBrackets(value) {
  return value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value;
}
