/**
 * The Windows Firewall rule that lets the local subnet reach phone access. Reading it needs no
 * rights; adding it asks the user through UAC.
 */

import { execFile } from "node:child_process";
import { join } from "node:path";

export interface FirewallState {
  /** A device on the subnet gets through. */
  allowed: boolean;
  /** A rule blocks this program, which overrides any that allows it. */
  blocked: boolean;
  /** Windows treats the network as public, which the rule does not cover. */
  publicNetwork: boolean;
}

export interface Firewall {
  check(port: number, address: string): Promise<FirewallState>;
  /** Rejects when the user declines, or the rule can't be added. */
  allow(port: number): Promise<void>;
}

const RULE = "PiShift² phone access";
const PRIVATE = 2;

const quote = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const encode = (script: string): string => Buffer.from(script, "utf16le").toString("base64");
/** Absolute, so nothing on PATH can stand in for it. */
const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function run(script: string, timeout: number): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(
    powershell,
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encode(script)],
    { windowsHide: true, timeout },
    (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
  );
  return promise;
}

export const windowsFirewall: Firewall = {
  async check(port, address) {
    if (process.platform !== "win32") return { allowed: true, blocked: false, publicNetwork: false };
    // The COM interfaces and CIM class answer in a second; the NetSecurity cmdlets take twenty.
    const output = await run(
      `$ErrorActionPreference='Stop'
$fw = New-Object -ComObject HNetCfg.FwPolicy2
$allowed = -not $fw.FirewallEnabled(${PRIVATE})
$blocked = $false
foreach ($rule in $fw.Rules) {
  if ($rule.Direction -ne 1 -or -not $rule.Enabled -or -not ($rule.Profiles -band ${PRIVATE}) -or $rule.ApplicationName -ne ${quote(process.execPath)}) { continue }
  if ($rule.Action -eq 0) { $blocked = $true }
  elseif ($rule.Name -eq ${quote(RULE)} -and $rule.LocalPorts -eq '${port}') { $allowed = $true }
}
$public = $false
foreach ($card in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
  if (@($card.GetIPProperties().UnicastAddresses | ForEach-Object { "$($_.Address)" }) -notcontains ${quote(address)}) { continue }
  $network = Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetConnectionProfile -Filter "InterfaceIndex=$($card.GetIPProperties().GetIPv4Properties().Index)"
  $public = $network -and $network.NetworkCategory -eq 0
}
"$allowed $blocked $public"`,
      30_000,
    );
    const [allowed, blocked, publicNetwork] = output.split(" ").map((word) => word === "True");
    return { allowed: allowed!, blocked: blocked!, publicNetwork: publicNetwork! };
  },

  async allow(port) {
    if (process.platform !== "win32") return;
    const add = `try {
  $ErrorActionPreference='Stop'
  $fw = New-Object -ComObject HNetCfg.FwPolicy2
  $fw.Rules.Remove(${quote(RULE)})
  $rule = New-Object -ComObject HNetCfg.FWRule
  $rule.Name = ${quote(RULE)}
  $rule.Description = 'Lets devices on the local network reach paired PiShift² chats.'
  $rule.ApplicationName = ${quote(process.execPath)}
  $rule.Protocol = 6
  $rule.LocalPorts = '${port}'
  $rule.RemoteAddresses = 'LocalSubnet'
  $rule.Direction = 1
  $rule.Action = 1
  $rule.Profiles = ${PRIVATE}
  $rule.Enabled = $true
  $fw.Rules.Add($rule)
} catch { exit 1 }`;
    await run(
      `$ErrorActionPreference='Stop'
$added = Start-Process -FilePath ${quote(powershell)} -ArgumentList '-NoProfile','-EncodedCommand','${encode(add)}' -Verb RunAs -WindowStyle Hidden -Wait -PassThru
exit $added.ExitCode`,
      180_000,
    );
  },
};
