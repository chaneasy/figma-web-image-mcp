import fs from "node:fs";
import { atomicWrite } from "./atomic-write.mjs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function assertWindows() {
  if (process.platform !== "win32") {
    throw new Error("DPAPI 仅适用于 Windows。");
  }
}

function runPowerShell(script, input) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      input,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
      maxBuffer: 8 * 1024 * 1024,
    }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error("Windows DPAPI 辅助进程失败，退出码 " + result.status);
  }
  return String(result.stdout || "").trim();
}

export function protectJson(value, targetFile) {
  assertWindows();
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const encodedInput = plaintext.toString("base64");
  plaintext.fill(0);
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$raw=[Console]::In.ReadToEnd().Trim()",
    "$bytes=[Convert]::FromBase64String($raw)",
    "$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$enc=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope)",
    "[Console]::Out.Write([Convert]::ToBase64String($enc))",
  ].join("; ");
  const encodedCiphertext = runPowerShell(script, encodedInput);
  const ciphertext = Buffer.from(encodedCiphertext, "base64");
  if (ciphertext.length < 100) {
    throw new Error("DPAPI 返回的密文长度异常。");
  }
  atomicWrite(targetFile, ciphertext);
  return ciphertext.length;
}

export function unprotectJson(sourceFile) {
  assertWindows();
  if (!fs.existsSync(sourceFile)) {
    const error = new Error("尚未保存 Figma 会话。");
    error.code = "FIGMA_LOGIN_REQUIRED";
    throw error;
  }
  const encodedCiphertext = fs.readFileSync(sourceFile, "base64");
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$blob=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    "$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$raw=[System.Security.Cryptography.ProtectedData]::Unprotect($blob,$null,$scope)",
    "[Console]::Out.Write([Convert]::ToBase64String($raw))",
  ].join("; ");
  const encodedPlaintext = runPowerShell(script, encodedCiphertext);
  const plaintext = Buffer.from(encodedPlaintext, "base64");
  try {
    return JSON.parse(plaintext.toString("utf8"));
  } finally {
    plaintext.fill(0);
  }
}
