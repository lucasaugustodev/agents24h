#!/bin/bash
# Disable Windows Firewall via RDP using xfreerdp headlessly (xvfb-run)
# Usage: disable-firewall-rdp.sh <IP> <USER> <PASSWORD>
# Requires: xvfb, freerdp2-x11
set -e

IP="$1"
USER="$2"
PASS="$3"

if [ -z "$IP" ] || [ -z "$USER" ] || [ -z "$PASS" ]; then
  echo "Usage: $0 <IP> <USER> <PASSWORD>"
  exit 1
fi

echo "[RDP-FW] Disabling Windows Firewall on $IP via RDP..."

# Use xfreerdp with /exec to run a command (or use keyboard automation)
# xfreerdp3 doesn't have direct command exec, so we use a workaround:
# Connect, send keystrokes to open cmd and disable firewall

# Method: Use xfreerdp's /shell parameter to launch a command directly
# On Windows Server, we can use RemoteApp or just automate keystrokes

# Try method 1: direct command via xfreerdp /app parameter
for attempt in $(seq 1 5); do
  echo "[RDP-FW] Attempt $attempt/5..."

  # xfreerdp with /app runs a remote application directly
  timeout 60 xvfb-run -a xfreerdp /v:"$IP" /u:"$USER" /p:"$PASS" \
    /cert:ignore /auth-only /sec:nla+ 2>/dev/null && {
    echo "[RDP-FW] Auth OK, now sending firewall disable command..."

    # Connect and run command via RemoteApp
    timeout 90 xvfb-run -a xfreerdp /v:"$IP" /u:"$USER" /p:"$PASS" \
      /cert:ignore /sec:nla+ \
      /app:"cmd.exe" /app-cmd:"/c netsh advfirewall set allprofiles state off" \
      2>&1 | head -20

    # If /app doesn't work, try alternate approach with shell
    if [ $? -ne 0 ]; then
      echo "[RDP-FW] /app method failed, trying /shell..."
      timeout 90 xvfb-run -a xfreerdp /v:"$IP" /u:"$USER" /p:"$PASS" \
        /cert:ignore /sec:nla+ \
        /shell:"cmd.exe /c netsh advfirewall set allprofiles state off && timeout /t 5 && exit" \
        2>&1 | head -20 || true
    fi

    echo "[RDP-FW] Command sent, waiting 10s for effect..."
    sleep 10

    # Verify by trying to connect to WinRM port (5985)
    if timeout 5 bash -c "echo >/dev/tcp/$IP/5985" 2>/dev/null; then
      echo "[RDP-FW] SUCCESS: WinRM port 5985 is now open!"
      exit 0
    fi

    # Also check port 5986 (WinRM HTTPS)
    if timeout 5 bash -c "echo >/dev/tcp/$IP/5986" 2>/dev/null; then
      echo "[RDP-FW] SUCCESS: WinRM port 5986 is now open!"
      exit 0
    fi

    echo "[RDP-FW] WinRM not yet open, retrying..."
  } || {
    echo "[RDP-FW] Auth failed or timeout on attempt $attempt"
  }

  sleep 15
done

echo "[RDP-FW] WARNING: Could not verify WinRM is open after 5 attempts"
echo "[RDP-FW] Will proceed anyway - WinRM check will catch issues downstream"
exit 0
