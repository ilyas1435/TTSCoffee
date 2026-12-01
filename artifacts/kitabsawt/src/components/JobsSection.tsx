import { useListJobs, useCancelJob, useDeleteJob, useResumeJob } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Activity, XCircle, Play, Trash2, ChevronDown, ChevronUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

function formatETA(seconds: number | null | undefined): string {
  if (seconds == null || seconds <= 0) return "";
  if (seconds < 60) return `~${Math.round(seconds)}s`;
  if (seconds < 3600) return `~${Math.round(seconds / 60)}m`;
  return `~${(seconds / 3600).toFixed(1)}h`;
}

const STATUS_LABEL: Record<string, string> = {
  queued: "Queued",
  extracting: "Extracting",
  formatting: "Formatting",
  converting: "Converting",
  packaging: "Merging",
  done: "Done",
  failed: "Failed",
  paused: "Paused",
  cancelled: "Cancelled",
};

const ACTIVE_JOB_STATUSES = new Set(["queued", "extracting", "formatting", "converting", "packaging"]);

export function JobsSection() {
  const queryClient = useQueryClient();
  const { data: jobs, refetch } = useListJobs();
  const cancelJob = useCancelJob({
    mutation: { onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      queryClient.invalidateQueries({ queryKey: ["/api/files"] });
      queryClient.invalidateQueries({ queryKey: ["/api/storage"] });
      queryClient.invalidateQueries({ queryKey: ["/api/jobs/queue-status"] });
    } },
  });
  const deleteJob = useDeleteJob({
    mutation: {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
        queryClient.invalidateQueries({ queryKey: ["/api/files"] });
        queryClient.invalidateQueries({ queryKey: ["/api/storage"] });
      },
    },
  });
  const resumeJob = useResumeJob({
    mutation: { onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/jobs"] }) },
  });

  const [expandedJobs, setExpandedJobs] = useState<Record<string, boolean>>({});
  const previousStatuses = useRef(new Map<string, string>());

  const hasActiveJobs = jobs?.some(job => ACTIVE_JOB_STATUSES.has(job.status)) ?? false;

  useEffect(() => {
    if (!jobs) return;
    const outputChanged = jobs.some(job =>
      previousStatuses.current.has(job.id) &&
      previousStatuses.current.get(job.id) !== job.status &&
      ["done", "cancelled"].includes(job.status),
    );
    previousStatuses.current = new Map(jobs.map(job => [job.id, job.status]));
    if (outputChanged) {
      void queryClient.invalidateQueries({ queryKey: ["/api/files"] });
      void queryClient.invalidateQueries({ queryKey: ["/api/storage"] });
    }
  }, [jobs, queryClient]);

  useEffect(() => {
    if (!hasActiveJobs) return undefined;
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refetch();
    }, 6000);
    return () => clearInterval(interval);
  }, [hasActiveJobs, refetch]);

  if (!jobs || jobs.length === 0) return null;

  const toggleExpand = (id: string) =>
    setExpandedJobs(prev => ({ ...prev, [id]: !prev[id] }));

  const getStatusColor = (status: string) => {
    switch (status) {
      case "queued": return "bg-yellow-50 text-yellow-700 border-yellow-200";
      case "extracting":
      case "formatting":
      case "converting":
      case "packaging": return "bg-blue-50 text-blue-700 border-blue-200";
      case "done": return "bg-green-50 text-green-700 border-green-200";
      case "failed": return "bg-red-50 text-red-700 border-red-200";
      default: return "bg-gray-50 text-gray-600 border-gray-200";
    }
  };

  return (
    <Card className="w-full mb-6 shadow-sm">
      <CardHeader className="pb-3 border-b border-border/50 px-4 py-3">
        <CardTitle className="text-base font-bold flex items-center gap-2">
          <Activity className="w-4 h-4 text-secondary shrink-0" />
          Background Operations
          {hasActiveJobs && (
            <span className="flex h-2.5 w-2.5 relative ml-1">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-secondary opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-secondary"></span>
            </span>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="pt-3 pb-3 space-y-2.5 px-3">
        {jobs.map(job => {
          const isDone = ["done", "cancelled", "failed"].includes(job.status);
          const isActive = !isDone && job.status !== "paused";
          const pct = Math.round(job.progress || 0);

          return (
            <Collapsible
              key={job.id}
              open={expandedJobs[job.id]}
              onOpenChange={() => toggleExpand(job.id)}
              className="border border-border rounded-lg overflow-hidden hover:border-primary/30 transition-colors bg-background"
            >
              <div className="p-3">
                {/* Header row: title + badges + actions */}
                <div className="flex items-start gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap mb-1">
                      <h3 className="font-semibold text-sm text-foreground truncate max-w-[180px] sm:max-w-none" dir="auto">
                        {job.title}
                      </h3>
                      <Badge variant="outline" className={`capitalize text-[11px] px-1.5 py-0 h-5 shrink-0 ${getStatusColor(job.status)}`}>
                        {STATUS_LABEL[job.status] ?? job.status}
                      </Badge>
                      {(job.options as any)?.sampleOnly && (
                        <Badge variant="secondary" className="text-[11px] px-1.5 py-0 h-5 shrink-0">Sample</Badge>
                      )}
                    </div>

                    {/* Active progress */}
                    {isActive && (
                      <div className="mt-1.5 space-y-1">
                        {/* Progress bar */}
                        <div className="flex items-center gap-2">
                          <Progress value={pct} className="h-2 flex-1" />
                          <span className="text-xs font-semibold text-primary w-8 text-right shrink-0">{pct}%</span>
                        </div>

                        {/* Operation label + counters + ETA */}
                        <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                          <span className="flex items-center gap-1 min-w-0 truncate">
                            <span className="inline-block animate-pulse w-1.5 h-1.5 bg-blue-500 rounded-full shrink-0"></span>
                            <span className="truncate">{job.currentOperation || "Processing..."}</span>
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0">
                            {job.processedPages != null && job.totalPages != null && (
                              <span className="text-muted-foreground">
                                {job.processedPages}/{job.totalPages}
                              </span>
                            )}
                            {job.estimatedSecondsLeft != null && job.estimatedSecondsLeft > 0 && (
                              <span className="text-primary font-semibold">
                                {formatETA(job.estimatedSecondsLeft)}
                              </span>
                            )}
                          </span>
                        </div>
                      </div>
                    )}

                    {job.status === "failed" && (
                      <p className="text-xs text-destructive mt-1 line-clamp-2">
                        {job.errorMessage || "An error occurred"}
                      </p>
                    )}
                    {job.status === "done" && (
                      <p className="text-xs text-green-600 mt-0.5">
                        Completed{job.outputFileIds?.length ? ` — ${job.outputFileIds.length} file(s) ready` : ""}
                      </p>
                    )}
                  </div>

                  {/* Action buttons */}
                  <div className="flex items-center gap-1 shrink-0 mt-0.5">
                    {isActive && (
                      <Button
                        size="sm" variant="outline"
                        onClick={() => cancelJob.mutate({ id: job.id })}
                        className="text-destructive hover:text-destructive hover:bg-destructive/10 h-7 px-2 text-xs"
                      >
                        <XCircle className="w-3 h-3 mr-1 shrink-0" />
                        <span className="hidden sm:inline">Cancel</span>
                      </Button>
                    )}
                    {job.status === "paused" && (
                      <Button
                        size="sm" variant="outline"
                        onClick={() => resumeJob.mutate({ id: job.id })}
                        className="text-primary hover:bg-primary/10 h-7 px-2 text-xs"
                      >
                        <Play className="w-3 h-3 mr-1 shrink-0" />
                        <span className="hidden sm:inline">Resume</span>
                      </Button>
                    )}
                    {isDone && (
                      <Button
                        size="sm" variant="ghost"
                        onClick={() => deleteJob.mutate({ id: job.id })}
                        className="w-7 h-7 p-0 text-muted-foreground hover:text-destructive"
                        title="Remove"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </Button>
                    )}
                    <CollapsibleTrigger asChild>
                      <Button size="sm" variant="ghost" className="w-7 h-7 p-0">
                        {expandedJobs[job.id] ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      </Button>
                    </CollapsibleTrigger>
                  </div>
                </div>
              </div>

              <CollapsibleContent className="bg-muted/30 border-t border-border px-3 py-2.5">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                  <div>
                    <span className="text-muted-foreground block uppercase tracking-wider text-[10px] mb-0.5">Created</span>
                    <span>{new Date(job.createdAt).toLocaleString()}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block uppercase tracking-wider text-[10px] mb-0.5">Language</span>
                    <span className="uppercase">{(job.options as any)?.language ?? "ar"}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block uppercase tracking-wider text-[10px] mb-0.5">Quality</span>
                    <span>{(job.options as any)?.bitrate} / {(job.options as any)?.encodingMode?.toUpperCase()}</span>
                  </div>
                  <div>
                    <span className="text-muted-foreground block uppercase tracking-wider text-[10px] mb-0.5">Source</span>
                    <span className="capitalize">{job.sourceType ?? "text"}</span>
                  </div>
                </div>
              </CollapsibleContent>
            </Collapsible>
          );
        })}
      </CardContent>
    </Card>
  );
}
