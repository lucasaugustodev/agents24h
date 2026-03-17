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
  const [showClipboard, setShowClipboard] = useState(false);
  const [clipboardText, setClipboardText] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);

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

      // Sync remote clipboard -> local
      rfb.addEventListener("clipboard", (e: any) => {
        const text = e.detail?.text;
        if (text) {
          setClipboardText(text);
          navigator.clipboard?.writeText(text).catch(() => {});
        }
      });

      rfbRef.current = rfb;
    } catch (err: any) {
      setStatus("error");
      setErrorMsg(err.message || "Failed to connect");
    }

    // Intercept Ctrl+V to sync local clipboard -> remote before VNC handles it
    const handlePaste = async (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "v" && rfbRef.current) {
        try {
          const text = await navigator.clipboard.readText();
          if (text) {
            rfbRef.current.clipboardPasteFrom(text);
          }
        } catch {
          // Clipboard API denied - user can use the clipboard panel
        }
      }
    };
    const container = containerRef.current;
    container?.addEventListener("keydown", handlePaste, true);

    return () => {
      container?.removeEventListener("keydown", handlePaste, true);
      if (rfbRef.current) {
        rfbRef.current.disconnect();
        rfbRef.current = null;
      }
    };
  }, [ip, password]);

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
    rfb.sendCtrlAltDel();
    await new Promise((r) => setTimeout(r, 2500));
    await typeString(rfb, adminPassword, 50);
    await new Promise((r) => setTimeout(r, 300));
    rfb.sendKey(0xff0d); // XK_Return
    setLoggingIn(false);
  };

  // Paste text from clipboard panel into the remote VM
  const pasteToRemote = () => {
    if (rfbRef.current && clipboardText) {
      rfbRef.current.clipboardPasteFrom(clipboardText);
      rfbRef.current.sendKey(0xffe3, "ControlLeft", true);
      rfbRef.current.sendKey(0x0076, "KeyV", true);
      rfbRef.current.sendKey(0x0076, "KeyV", false);
      rfbRef.current.sendKey(0xffe3, "ControlLeft", false);
    }
  };

  // Copy from remote: read what's in the clipboard panel
  const copyFromRemote = async () => {
    if (clipboardText) {
      try {
        await navigator.clipboard.writeText(clipboardText);
      } catch {
        // fallback: select the textarea so user can Ctrl+C manually
      }
    }
  };

  return (
    <div className="relative flex-1 flex flex-col">
      {/* Toolbar */}
      {status === "connected" && (
        <div className="absolute top-2 right-2 z-20 flex items-center gap-2 bg-black/70 backdrop-blur-sm rounded-lg px-3 py-2">
          <button
            onClick={() => setShowClipboard((v) => !v)}
            className={`px-3 py-1.5 text-white text-xs font-medium rounded transition-colors ${
              showClipboard ? "bg-blue-600 hover:bg-blue-700" : "bg-zinc-700 hover:bg-zinc-600"
            }`}
            title="Clipboard (copy/paste)"
          >
            Clipboard
          </button>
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

      {/* Clipboard panel */}
      {status === "connected" && showClipboard && (
        <div className="absolute top-14 right-2 z-20 w-80 bg-zinc-900/95 backdrop-blur-sm border border-zinc-700 rounded-lg p-3 shadow-xl">
          <p className="text-xs text-zinc-400 mb-2">
            Cole texto aqui e clique "Colar na VM", ou copie da VM abaixo.
          </p>
          <textarea
            value={clipboardText}
            onChange={(e) => setClipboardText(e.target.value)}
            placeholder="Cole ou digite o texto aqui..."
            className="w-full h-24 bg-zinc-800 border border-zinc-600 rounded px-2 py-1.5 text-sm text-white resize-none focus:outline-none focus:border-blue-500"
            onPaste={async (e) => {
              // Also accept browser paste into the textarea
              e.preventDefault();
              const text = e.clipboardData.getData("text");
              setClipboardText(text);
            }}
          />
          <div className="flex gap-2 mt-2">
            <button
              onClick={pasteToRemote}
              disabled={!clipboardText}
              className="flex-1 px-3 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:bg-zinc-700 disabled:opacity-50 text-white text-xs font-medium rounded transition-colors"
            >
              Colar na VM
            </button>
            <button
              onClick={copyFromRemote}
              disabled={!clipboardText}
              className="flex-1 px-3 py-1.5 bg-zinc-700 hover:bg-zinc-600 disabled:opacity-50 text-white text-xs font-medium rounded transition-colors"
            >
              Copiar da VM
            </button>
          </div>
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
