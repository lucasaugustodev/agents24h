import { useEffect, useRef, useState } from "react";
// @ts-expect-error no types for noVNC
import RFB from "@novnc/novnc/core/rfb.js";

interface VncViewerProps {
  ip: string;
  password?: string;
  adminPassword?: string;
}

export function VncViewer({ ip, password, adminPassword }: VncViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const rfbRef = useRef<any>(null);
  const [status, setStatus] = useState<"connecting" | "connected" | "disconnected" | "error">("connecting");
  const [errorMsg, setErrorMsg] = useState("");

  useEffect(() => {
    if (!containerRef.current || !ip) return;

    const token = localStorage.getItem("hiveclip.token");
    if (!token) {
      setStatus("error");
      setErrorMsg("Not authenticated");
      return;
    }

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${wsProto}//${window.location.host}/api/vnc/${ip}?token=${encodeURIComponent(token)}`;

    setStatus("connecting");

    try {
      const rfb = new RFB(containerRef.current, wsUrl, {
        credentials: { password: password || "" },
      });

      rfb.scaleViewport = true;
      rfb.resizeSession = true;
      rfb.showDotCursor = true;

      rfb.addEventListener("connect", () => {
        setStatus("connected");
      });

      rfb.addEventListener("disconnect", (e: any) => {
        if (e.detail?.clean) {
          setStatus("disconnected");
        } else {
          setStatus("error");
          setErrorMsg("Connection lost. VNC server may not be running on the VM yet.");
        }
      });

      rfb.addEventListener("credentialsrequired", () => {
        if (password) {
          rfb.sendCredentials({ password });
        } else {
          setStatus("error");
          setErrorMsg("VNC password required");
        }
      });

      rfbRef.current = rfb;
    } catch (err: any) {
      setStatus("error");
      setErrorMsg(err.message || "Failed to connect");
    }

    return () => {
      if (rfbRef.current) {
        rfbRef.current.disconnect();
        rfbRef.current = null;
      }
    };
  }, [ip, password]);

  const [loggingIn, setLoggingIn] = useState(false);

  const sendCtrlAltDel = () => {
    rfbRef.current?.sendCtrlAltDel();
  };

  const typeString = (rfb: any, text: string, delay: number) => {
    return new Promise<void>((resolve) => {
      let i = 0;
      const interval = setInterval(() => {
        if (i >= text.length) {
          clearInterval(interval);
          resolve();
          return;
        }
        const code = text.charCodeAt(i);
        rfb.sendKey(code);
        i++;
      }, delay);
    });
  };

  const autoLogin = async () => {
    const rfb = rfbRef.current;
    if (!rfb || !adminPassword) return;
    setLoggingIn(true);
    // 1. Send Ctrl+Alt+Del to get to login screen
    rfb.sendCtrlAltDel();
    // 2. Wait for login screen to appear
    await new Promise((r) => setTimeout(r, 2500));
    // 3. Type the password character by character
    await typeString(rfb, adminPassword, 50);
    // 4. Press Enter
    await new Promise((r) => setTimeout(r, 300));
    rfb.sendKey(0xff0d); // XK_Return
    setLoggingIn(false);
  };

  return (
    <div className="relative flex-1 flex flex-col">
      {status === "connected" && (
        <div className="absolute top-2 right-2 z-20 flex items-center gap-2 bg-black/70 backdrop-blur-sm rounded-lg px-3 py-2">
          <button
            onClick={sendCtrlAltDel}
            className="px-3 py-1.5 bg-zinc-700 hover:bg-zinc-600 text-white text-xs font-medium rounded transition-colors"
          >
            Ctrl+Alt+Del
          </button>
          {adminPassword && (
            <button
              onClick={autoLogin}
              disabled={loggingIn}
              className="px-3 py-1.5 bg-green-600 hover:bg-green-700 disabled:bg-green-800 disabled:opacity-60 text-white text-xs font-medium rounded transition-colors"
            >
              {loggingIn ? "Logging in..." : "Login"}
            </button>
          )}
        </div>
      )}
      {status === "connecting" && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 z-10">
          <div className="text-center space-y-2">
            <div className="animate-spin h-8 w-8 border-2 border-primary border-t-transparent rounded-full mx-auto" />
            <p className="text-sm text-muted-foreground">Connecting to {ip}...</p>
          </div>
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 z-10">
          <div className="text-center space-y-2 max-w-md px-4">
            <p className="text-sm text-destructive">{errorMsg}</p>
            <p className="text-xs text-muted-foreground">
              TightVNC installs automatically on new VMs. It may take 10-15 minutes after provisioning.
            </p>
          </div>
        </div>
      )}
      {status === "disconnected" && (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 z-10">
          <p className="text-sm text-muted-foreground">Disconnected from remote desktop</p>
        </div>
      )}
      <div ref={containerRef} className="flex-1" />
    </div>
  );
}
