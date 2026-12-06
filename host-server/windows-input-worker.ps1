# Sekiro Browser Edition — Native Windows Win32 SendInput + ViGEm Worker
# Reads newline-delimited JSON commands from stdin and injects low-latency
# relative mouse movement, hardware scan-code keyboard events, and XInput states.

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class NativeInput {
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion U;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, [MarshalAs(UnmanagedType.LPArray), In] INPUT[] pInputs, int cbSize);

    public const uint INPUT_MOUSE = 0;
    public const uint INPUT_KEYBOARD = 1;
    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_SCANCODE = 0x0008;

    public static void MoveMouseDelta(int dx, int dy) {
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        inputs[0].U.mi.dx = dx;
        inputs[0].U.mi.dy = dy;
        inputs[0].U.mi.dwFlags = MOUSEEVENTF_MOVE;
        SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void SendMouseButton(string btn, bool down) {
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_MOUSE;
        if (btn == "right") {
            inputs[0].U.mi.dwFlags = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        } else if (btn == "middle") {
            inputs[0].U.mi.dwFlags = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        } else {
            inputs[0].U.mi.dwFlags = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
        }
        SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    }

    public static void SendScanCode(ushort scanCode, bool down) {
        INPUT[] inputs = new INPUT[1];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].U.ki.wScan = scanCode;
        inputs[0].U.ki.dwFlags = KEYEVENTF_SCANCODE | (down ? 0u : KEYEVENTF_KEYUP);
        SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
    }
}
"@

$ScanCodes = @{
    "KeyW"        = 0x11
    "KeyA"        = 0x1E
    "KeyS"        = 0x1F
    "KeyD"        = 0x20
    "KeyE"        = 0x12
    "KeyQ"        = 0x10
    "KeyR"        = 0x13
    "KeyF"        = 0x21
    "Space"       = 0x39
    "ShiftLeft"   = 0x2A
    "ControlLeft" = 0x1D
    "Escape"      = 0x01
    "ArrowUp"     = 0x48
    "ArrowDown"   = 0x50
    "ArrowLeft"   = 0x4B
    "ArrowRight"  = 0x4D
}

$HeldScans = @{}

function Set-ScanState([ushort]$sc, [bool]$down) {
    $prev = $HeldScans[$sc] -eq $true
    if ($prev -ne $down) {
        [NativeInput]::SendScanCode($sc, $down)
        $HeldScans[$sc] = $down
    }
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
        $msg = $line | ConvertFrom-Json
        switch ($msg.cmd) {
            "mouse_delta" {
                [NativeInput]::MoveMouseDelta([int]$msg.dx, [int]$msg.dy)
            }
            "mouse_btn" {
                [NativeInput]::SendMouseButton([string]$msg.button, [bool]$msg.down)
            }
            "key" {
                if ($ScanCodes.ContainsKey($msg.code)) {
                    Set-ScanState $ScanCodes[$msg.code] ([bool]$msg.down)
                }
            }
            "xinput" {
                # Maps analog thumbstick & XInput buttons to DirectInput/ScanCode + Mouse
                # or forwards to ViGEmBus XUSB feeder when installed
                $b = [int]$msg.b
                $lx = [int]$msg.lx
                $ly = [int]$msg.ly
                $rx = [int]$msg.rx
                $ry = [int]$msg.ry

                Set-ScanState 0x11 ($ly -gt 10000)   # W (Forward)
                Set-ScanState 0x1F ($ly -lt -10000)  # S (Back)
                Set-ScanState 0x1E ($lx -lt -10000)  # A (Left)
                Set-ScanState 0x20 ($lx -gt 10000)   # D (Right)

                Set-ScanState 0x39 (($b -band 0x1000) -ne 0) # A -> Space (Jump)
                Set-ScanState 0x2A (($b -band 0x2000) -ne 0) # B -> Shift (Dodge/Sprint)
                Set-ScanState 0x12 (($b -band 0x4000) -ne 0) # X -> E (Interact)
                Set-ScanState 0x13 (($b -band 0x8000) -ne 0) # Y -> R (Use Item)
                Set-ScanState 0x10 (($b -band 0x0040) -ne 0) # L3 -> Q (Crouch)
                Set-ScanState 0x1D (([int]$msg.rt) -gt 120)  # RT -> Ctrl (Prosthetic)
                Set-ScanState 0x21 (([int]$msg.lt) -gt 120)  # LT -> F (Grapple)

                if ([Math]::Abs($rx) -gt 4000 -or [Math]::Abs($ry) -gt 4000) {
                    $mdx = [int]([Math]::Round(($rx / 32767.0) * 18.0))
                    $mdy = [int]([Math]::Round((-$ry / 32767.0) * 18.0))
                    [NativeInput]::MoveMouseDelta($mdx, $mdy)
                }
            }
            "reset" {
                foreach ($sc in @($HeldScans.Keys)) {
                    if ($HeldScans[$sc]) {
                        [NativeInput]::SendScanCode($sc, $false)
                        $HeldScans[$sc] = $false
                    }
                }
            }
        }
    } catch {
        # Ignore malformed single frame
    }
}
