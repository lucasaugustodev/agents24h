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

  const sendCtrlAltDel = () => {
    if (rfbRef.current) {
      rfbRef.current.sendCtrlAltDel();
    }
  };

  return (
    <div className="relative flex-1 flex flex-col">
      {status === "connected" && (
        <div className="absolute top-2 right-2 z-20 flex items-center gap-2 bg-black/70 backdrop-blur-sm rounded-lg px-3 py-2">
          {adminPassword && (
            <div className="flex items-center gap-1.5 border-r border-white/20 pr-3 mr-1">
              <span className="text-[10px] text-white/60">Password:</span>
              <code className="text-xs text-yellow-300 font-mono select-all">{adminPassword}</code>
              <button
                onClick={() => navigator.clipboard.writeText(adminPassword)}
                className="px-1.5 py-0.5 bg-white/10 hover:bg-white/20 text-white/80 text-[10px] rounded transition-colors"
                title="Copy password"
              >
                Copy
              </button>
            </div>
          )}
          <button
            onClick={sendCtrlAltDel}
            className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-medium rounded transition-colors"
          >
            Ctrl+Alt+Del
          </button>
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
