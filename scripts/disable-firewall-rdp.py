"""
disable-firewall-rdp.py
-----------------------
Disables Windows Firewall on a target VM using xfreerdp + xdotool headlessly.
Runs entirely on Linux (no Windows relay needed).

Usage:
    python disable-firewall-rdp.py <target_ip> <rdp_user> <rdp_password>

Or via environment variables:
    TARGET_IP, RDP_USER, RDP_PASSWORD

Requires: xvfb, xfreerdp (freerdp2-x11), xdotool
"""

import os
import sys
import subprocess
import time
import signal

TARGET_IP = sys.argv[1] if len(sys.argv) > 1 else os.environ.get("TARGET_IP", "")
RDP_USER = sys.argv[2] if len(sys.argv) > 2 else os.environ.get("RDP_USER", "Administrator")
RDP_PASS = sys.argv[3] if len(sys.argv) > 3 else os.environ.get("RDP_PASSWORD", "")


def check_port(ip: str, port: int, timeout: float = 5) -> bool:
    """Check if a TCP port is reachable."""
    import socket
    try:
        s = socket.create_connection((ip, port), timeout=timeout)
        s.close()
        return True
    except (OSError, ConnectionRefusedError):
        return False


def run_command_via_rdp(ip: str, user: str, password: str, command: str, timeout: int = 120) -> bool:
    """
    Connect via xfreerdp in Xvfb, use xdotool to type and execute a command.
    Returns True if the command was sent (doesn't guarantee execution).
    """
    # Start Xvfb on a random display
    display = ":99"
    env = os.environ.copy()
    env["DISPLAY"] = display

    # Start Xvfb
    xvfb_proc = subprocess.Popen(
        ["Xvfb", display, "-screen", "0", "1280x1024x24"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    time.sleep(1)

    try:
        # Start xfreerdp
        rdp_args = [
            "xfreerdp",
            f"/v:{ip}",
            f"/u:{user}",
            f"/p:{password}",
            "/cert:ignore",
            "/sec:nla",
            "/size:1280x1024",
            "/log-level:ERROR",
        ]
        print(f"[rdp-fw] Connecting to {ip} via xfreerdp...")
        rdp_proc = subprocess.Popen(
            rdp_args,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )

        # Wait for RDP session to establish
        print("[rdp-fw] Waiting 15s for RDP session to establish...")
        time.sleep(15)

        if rdp_proc.poll() is not None:
            stderr = rdp_proc.stderr.read().decode("utf-8", errors="replace")
            print(f"[rdp-fw] xfreerdp exited early: {stderr[:500]}")
            return False

        # Use xdotool to type Win+R (Run dialog), then the command
        print(f"[rdp-fw] Sending command via xdotool: {command[:80]}...")

        # Open Run dialog with Win+R
        subprocess.run(["xdotool", "key", "super+r"], env=env, timeout=5)
        time.sleep(3)

        # Type the command
        # xdotool type has issues with special chars, so use xdotool key for each char
        # But for simple commands like netsh, type works fine
        full_cmd = f"cmd /c {command}"
        subprocess.run(["xdotool", "type", "--clearmodifiers", "--delay", "30", full_cmd], env=env, timeout=30)
        time.sleep(1)

        # Press Enter
        subprocess.run(["xdotool", "key", "Return"], env=env, timeout=5)
        print("[rdp-fw] Command sent, waiting 10s for execution...")
        time.sleep(10)

        # Cleanup
        rdp_proc.terminate()
        try:
            rdp_proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            rdp_proc.kill()

        return True

    finally:
        xvfb_proc.terminate()
        try:
            xvfb_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            xvfb_proc.kill()


def main():
    if not TARGET_IP:
        print("[rdp-fw] ERROR: TARGET_IP is required", file=sys.stderr)
        sys.exit(1)
    if not RDP_PASS:
        print("[rdp-fw] ERROR: RDP_PASSWORD is required", file=sys.stderr)
        sys.exit(1)

    print(f"[rdp-fw] Target: {TARGET_IP}, User: {RDP_USER}")

    # Check if WinRM is already open (maybe firewall is already off)
    if check_port(TARGET_IP, 5985, 3):
        print("[rdp-fw] WinRM port 5985 already open! Skipping firewall disable.")
        sys.exit(0)

    # Command to disable firewall AND enable WinRM
    firewall_cmd = (
        "powershell -Command \""
        "netsh advfirewall set allprofiles state off; "
        "Set-Service WinRM -StartupType Automatic; "
        "Start-Service WinRM; "
        "winrm quickconfig -force; "
        "winrm set winrm/config/service '@{AllowUnencrypted=\\\"true\\\"}'; "
        "winrm set winrm/config/service/auth '@{Basic=\\\"true\\\"}'\""
    )

    for attempt in range(1, 6):
        print(f"\n[rdp-fw] Attempt {attempt}/5...")
        ok = run_command_via_rdp(TARGET_IP, RDP_USER, RDP_PASS, firewall_cmd)

        if ok:
            # Check if WinRM is now open
            time.sleep(5)
            if check_port(TARGET_IP, 5985, 5):
                print(f"[rdp-fw] SUCCESS: WinRM port 5985 is now open on {TARGET_IP}!")
                sys.exit(0)
            if check_port(TARGET_IP, 5986, 5):
                print(f"[rdp-fw] SUCCESS: WinRM port 5986 is now open on {TARGET_IP}!")
                sys.exit(0)
            print("[rdp-fw] Command sent but WinRM not yet open, retrying...")
        else:
            print("[rdp-fw] RDP connection failed, retrying...")

        time.sleep(15)

    print("[rdp-fw] WARNING: Could not verify WinRM is open after all attempts")
    print("[rdp-fw] Proceeding anyway - provisioner WinRM check will catch issues")
    sys.exit(0)


if __name__ == "__main__":
    main()
