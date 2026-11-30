import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { safeEndpoint } from "./web/data.js";

const directory = process.env.YEROOM_DATA_DIR || join(process.env.LOCALAPPDATA || process.cwd(), "Yeroom");
const file = join(directory, "model.dpapi");
let updating = Promise.resolve();

function protect(operation, bytes) {
  const command = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$inputBytes=[Convert]::FromBase64String([Console]::In.ReadToEnd()); " +
    "$result=[System.Security.Cryptography.ProtectedData]::" + operation +
    "($inputBytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); " +
    "[Console]::Out.Write([Convert]::ToBase64String($result))";
  return new Promise((resolve, reject) => {
    const powershell = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let encoded = "";
    const failure = () => reject(new Error("无法使用 Windows 凭据加密，请在当前 Windows 帐户下重试。"));
    powershell.stdout.setEncoding("utf8");
    powershell.stdout.on("data", chunk => { encoded += chunk; });
    powershell.on("error", failure);
    powershell.on("close", status => status === 0 && encoded ? resolve(Buffer.from(encoded, "base64")) : failure());
    powershell.stdin.on("error", failure);
    powershell.stdin.end(bytes.toString("base64"));
  });
}

export async function readCredentials() {
  let encrypted;
  try {
    encrypted = await readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const plain = await protect("Unprotect", encrypted);
  return JSON.parse(plain.toString("utf8"));
}

export function modelStatus(credentials) {
  return credentials ? { configured: true, endpoint: credentials.endpoint, model: credentials.model } : { configured: false };
}

export class SettingsError extends Error {}

function changeCredentials(operation) {
  const result = updating.then(operation);
  updating = result.catch(() => {});
  return result;
}

export function saveCredentials({ endpoint: rawEndpoint, model, key }) {
  return changeCredentials(async () => {
    let endpoint;
    try {
      endpoint = typeof rawEndpoint === "string" && rawEndpoint.length < 2048 ? safeEndpoint(rawEndpoint.trim()) : null;
    } catch {
      throw new SettingsError("请填写有效的 HTTPS 模型接口地址。");
    }
    if (!endpoint || typeof model !== "string" || !model.trim() || model.length > 160) {
      throw new SettingsError("请填写有效的接口地址和模型名称。");
    }
    if (!key) {
      const previous = await readCredentials();
      if (previous?.endpoint === endpoint) key = previous.key;
    }
    if (typeof key !== "string" || !key.trim() || key.length > 2048 || /[\r\n]/.test(key)) {
      throw new SettingsError("首次接入或更换接口地址时，请填写 API 密钥。");
    }
    const credentials = { endpoint, model: model.trim(), key: key.trim() };
    const encrypted = await protect("Protect", Buffer.from(JSON.stringify(credentials)));
    await mkdir(directory, { recursive: true });
    const temporary = join(directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, encrypted, { flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return modelStatus(credentials);
  });
}

export function clearCredentials() {
  return changeCredentials(async () => {
    await rm(file, { force: true });
    return modelStatus(null);
  });
}
