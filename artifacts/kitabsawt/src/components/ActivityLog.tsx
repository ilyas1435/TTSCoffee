import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { apiUrl } from "@/lib/api";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Terminal, ChevronDown, Trash2, AlertTriangle, Info, Loader2 } from "lucide-react";

interface LogEntry {
  id: number;
  level: string;
  source: string;
  message: string;
  details: string | null;
  jobId: string | null;
  createdAt: string;
}

export function ActivityLog() {
  const [open, setOpen] = useState(false);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(false);

  const fetchLogs = useCallback(async (showLoading = false) => {
    if (showLoading) setLoading(true);
    try {
      const res = await fetch(apiUrl("/api/logs?limit=50"));
      if (res.ok) {
        const nextLogs: LogEntry[] = await res.json();
        setLogs(current =>
          current.length === nextLogs.length &&
          current.every((entry, index) => entry.id === nextLogs[index]?.id)
            ? current
            : nextLogs,
        );
      }
    } catch {
      // Keep the last successful log view when the server is temporarily unavailable.
    } finally {
      if (showLoading) setLoading(false);
    }
  }, []);

  const clearLogs = async () => {
    try {
      await fetch(apiUrl("/api/logs"), { method: "DELETE" });
      setLogs([]);
    } catch {}
  };

  useEffect(() => {
    if (!open) return;
    void fetchLogs(true);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void fetchLogs();
    }, 10000);
    return () => window.clearInterval(interval);
  }, [open, fetchLogs]);

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div className="flex items-center gap-2 mb-2">
        <CollapsibleTrigger asChild>
          <Button variant="ghost" size="sm" className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground">
            <Terminal className="w-4 h-4" />
            Activity Log
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
          </Button>
        </CollapsibleTrigger>
        {open && (
          <Button variant="ghost" size="sm" className="text-xs text-muted-foreground hover:text-destructive" onClick={clearLogs}>
            <Trash2 className="w-3 h-3 mr-1" /> Clear
          </Button>
        )}
      </div>
      <CollapsibleContent>
        <Card className="border border-border shadow-none bg-background">
          <CardContent className="p-0">
            <div className="max-h-64 overflow-y-auto divide-y divide-border/50">
              {loading && logs.length === 0 && (
                <div className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm">
                  <Loader2 className="w-4 h-4 animate-spin" /> Loading...
                </div>
              )}
              {logs.length === 0 && !loading && (
                <div className="text-center py-6 text-sm text-muted-foreground">No activity yet</div>
              )}
              {logs.map(log => (
                <div key={log.id} className="px-3 py-2 text-xs flex gap-2 items-start">
                  <span className="shrink-0 mt-0.5">
                    {log.level === "error" ? <AlertTriangle className="w-3.5 h-3.5 text-destructive" />
                      : log.level === "warn" ? <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                        : <Info className="w-3.5 h-3.5 text-primary" />}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-semibold text-foreground">{log.source.toUpperCase()}</span>
                      <span className="text-muted-foreground">{new Date(log.createdAt).toLocaleTimeString()}</span>
                      {log.jobId && <span className="text-muted-foreground">#{log.jobId.slice(0, 8)}</span>}
                    </div>
                    <p className="text-foreground mt-0.5">{log.message}</p>
                    {log.details && <p className="text-muted-foreground mt-0.5 break-all">{log.details}</p>}
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      </CollapsibleContent>
    </Collapsible>
  );
}
