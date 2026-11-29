# Phase 3 Windows OS Probe Fixtures

All fixtures in this directory are derived from controlled live Windows 11 24H2 (Build 26100) + Windows PowerShell 5.1 (`5.1.26100`) Spikes executed on `2026-11-27`, with all OS usernames redacted to `<USER>` and all tokens/secrets stripped (`<REDACTED>`).

## Files

1. **`win32-cim-processes.json`**
   - Captures the exact JSON shape returned by `ConvertTo-Json -InputObject @($items) -Compress -Depth 3` over `Get-CimInstance -ClassName Win32_Process`.
   - Covers:
     - `CommandLine: null` / `ExecutablePath: null` (`System` PID 4);
     - Real Antigravity ancestry chain: `explorer.exe (8172) -> Antigravity.exe (26272) -> language_server.exe (37156) -> powershell.exe (43384) -> node.exe (53568)`;
     - Self-preservation case: `agy-vitals` MCP Server (`45740`) sharing `ParentProcessId: 37156` (`language_server.exe`) with Antigravity `run_command` shells;
     - Non-ASCII UTF-8 Chinese characters (`中文路径测试_SpikeA_αβγ`) in `CommandLine`;
     - Both `CreationDate` (`/Date(<ms>)/`) and `CreationDateIso` (`2026-11-27T07:56:45.5203340Z`), plus string-encoded `uint64` counters (`KernelModeTime`, `UserModeTime`, `ReadTransferCount`, `WriteTransferCount`, `OtherTransferCount`, `OtherOperationCount`).

2. **`win32-orphan-grandchild.json`**
   - Two consecutive CIM snapshots (`snapshot1`, `snapshot2`, ~2.5s apart) reproducing all controlled Spike C cases:
     - Orphan grandchild `node.exe` (`53236`) whose `ParentProcessId` (`48892`) has already exited (`48892` absent from both snapshots, `CreationDateIso` +576 ms after parent launch);
     - `stdin`-blocked `node.exe` (`54524`): 0 CPU / 0 IO / 0 `OtherTransferCount` / 0 `OtherOperationCount` delta;
     - Silent CPU compute `node.exe` (`44424`): `+41,250,000` (4125 ms) CPU delta, 0 IO delta;
     - Idle loopback TCP wait `node.exe` (`44952`): 0 deltas across all counters;
     - Active loopback HTTP client `node.exe` (`54380`): `+468,750` (46.875 ms) CPU delta and `+45` `OtherOperationCount` delta while `OtherTransferCount` stayed `0`.

3. **`win32-net-tcp-listen.json`**
   - Exact JSON shapes returned by `Get-NetTCPConnection -State Listen` with `@{N='State';E={[string]$_.State}}` and `ConvertTo-Json -InputObject @($items) -Compress -Depth 3` for `empty` (0 match), `single` (1 PID), and `multi` (multiple PIDs/ports).
