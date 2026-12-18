import {
  useListFiles, useDeleteFile, useRenameFile,
  useDeleteFiles, useCreateZip, useArchiveFile, useGetStorageStats,
} from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";
import { apiUrl } from "@/lib/api";
import {
  FileAudio, Download, Trash2, Edit2, Archive, CheckSquare, Square,
  FolderArchive, Play, Pause, Loader2, Settings, ExternalLink,
  FileText, Eraser,
} from "lucide-react";
import { useState, useEffect } from "react";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
  DialogFooter, DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

// ---------- Archive.org settings (localStorage + backend) ----------
function useArchiveSettings() {
  const [accessKey, setAccessKey] = useState(() => localStorage.getItem("archive_access_key") ?? "");
  const [secretKey, setSecretKey] = useState(() => localStorage.getItem("archive_secret_key") ?? "");
  const [hasServerKeys, setHasServerKeys] = useState(false);

  useEffect(() => {
    fetch(apiUrl("/api/settings"))
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (data?.hasArchiveKeys) setHasServerKeys(true);
      })
      .catch(() => {});
  }, []);

  const save = async (ak: string, sk: string) => {
    const response = await fetch(apiUrl("/api/settings"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archiveAccessKey: ak.trim(), archiveSecretKey: sk.trim() }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || "Failed to save Archive.org API keys");
    setAccessKey(ak);
    setSecretKey(sk);
    localStorage.setItem("archive_access_key", ak);
    localStorage.setItem("archive_secret_key", sk);
    setHasServerKeys(Boolean(data?.hasArchiveKeys));
  };

  return { accessKey, secretKey, save, hasKeys: Boolean((accessKey && secretKey) || hasServerKeys) };
}

export function FilesSection() {
  const { data: fileList, refetch } = useListFiles();
  const { data: stats } = useGetStorageStats();
  const deleteFile = useDeleteFile();
  const deleteFiles = useDeleteFiles();
  const renameFile = useRenameFile();
  const createZip = useCreateZip();
  const archiveFile = useArchiveFile();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const archiveSettings = useArchiveSettings();

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [playingId, setPlayingId] = useState<string | null>(null);

  const [renameDialog, setRenameDialog] = useState({ isOpen: false, id: "", name: "" });
  const [archiveDialog, setArchiveDialog] = useState({
    isOpen: false, id: "", title: "", identifier: "", description: "",
  });
  const [bulkArchiveDialog, setBulkArchiveDialog] = useState({
    isOpen: false, identifier: "", title: "", description: "",
  });
  const [settingsDialog, setSettingsDialog] = useState(false);
  const [settingsForm, setSettingsForm] = useState({ accessKey: "", secretKey: "" });
  const [cleaning, setCleaning] = useState(false);

  const files = fileList?.files || [];
  const anyUploading = files.some(f => f.archiveStatus === "uploading");

  useEffect(() => {
    if (!anyUploading) return undefined;
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void refetch();
    }, 8000);
    return () => clearInterval(interval);
  }, [anyUploading, refetch]);

  const toggleSelect = (id: string) =>
    setSelectedIds(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const toggleSelectAll = () =>
    setSelectedIds(selectedIds.size === files.length ? new Set() : new Set(files.map(f => f.id)));

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/files"] });
    queryClient.invalidateQueries({ queryKey: ["/api/storage"] });
    queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
  };

  const handleBulkDelete = async () => {
    if (!selectedIds.size || !confirm(`Delete ${selectedIds.size} file(s)?`)) return;
    try {
      await deleteFiles.mutateAsync({ data: { ids: Array.from(selectedIds) } });
      setSelectedIds(new Set());
      invalidate();
    } catch {
      toast({ title: "Delete failed", variant: "destructive" });
    }
  };

  const handleBulkZip = async () => {
    const selectedAudio = files.filter(file =>
      selectedIds.has(file.id) && (file.type === "mp3" || file.type === "zip"),
    );
    if (selectedAudio.length < 2) {
      toast({ title: "ZIP not needed", description: "Select at least two files to create an archive." });
      return;
    }
    const name = prompt("Enter name for ZIP file:");
    if (!name) return;
    try {
      await createZip.mutateAsync({ data: { ids: selectedAudio.map(file => file.id), name } });
      setSelectedIds(new Set());
      invalidate();
      toast({ title: "ZIP created" });
    } catch (e: any) {
      toast({ title: "Failed to create ZIP", description: e?.message, variant: "destructive" });
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm("Delete this file?")) return;
    try {
      await deleteFile.mutateAsync({ id });
      invalidate();
    } catch {
      toast({ title: "Delete failed", variant: "destructive" });
    }
  };

  const submitRename = async () => {
    if (!renameDialog.name) return;
    try {
      await renameFile.mutateAsync({ id: renameDialog.id, data: { name: renameDialog.name } });
      setRenameDialog({ isOpen: false, id: "", name: "" });
      invalidate();
    } catch {
      toast({ title: "Rename failed", variant: "destructive" });
    }
  };

  const requireKeys = (onMissing: () => void): boolean => {
    if (archiveSettings.hasKeys) return true;
    toast({ title: "Archive.org API keys required", description: "Click the gear icon to add them.", variant: "destructive" });
    onMissing();
    return false;
  };

  const submitArchive = async () => {
    const { id, identifier, title, description } = archiveDialog;
    if (!identifier || !title) return;
    if (!requireKeys(() => {
      setArchiveDialog(p => ({ ...p, isOpen: false }));
      setSettingsForm({ accessKey: archiveSettings.accessKey, secretKey: archiveSettings.secretKey });
      setSettingsDialog(true);
    })) return;

    try {
      await archiveFile.mutateAsync({
        id,
        data: {
          identifier,
          title,
          description,
        },
      });
      setArchiveDialog({ isOpen: false, id: "", title: "", identifier: "", description: "" });
      invalidate();
      toast({ title: "Upload to Archive.org started" });
    } catch (e: any) {
      toast({ title: "Archive upload failed", description: e?.message, variant: "destructive" });
    }
  };

  // Bulk archive: ALL selected files → ONE Archive.org identifier
  const submitBulkArchive = async () => {
    const { identifier, title, description } = bulkArchiveDialog;
    if (!identifier || !title) return;
    if (!requireKeys(() => {
      setBulkArchiveDialog(p => ({ ...p, isOpen: false }));
      setSettingsForm({ accessKey: archiveSettings.accessKey, secretKey: archiveSettings.secretKey });
      setSettingsDialog(true);
    })) return;

    const selectedArchiveFiles = files.filter(f =>
      selectedIds.has(f.id) && (f.type === "mp3" || f.type === "zip"),
    );
    if (!selectedArchiveFiles.length) {
      toast({ title: "No uploadable files selected", variant: "destructive" });
      return;
    }

    setBulkArchiveDialog(p => ({ ...p, isOpen: false }));

    try {
      const response = await fetch(apiUrl("/api/files/archive-batch"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ids: selectedArchiveFiles.map(f => f.id),
          identifier,
          title,
          description,
          accessKey: archiveSettings.accessKey,
          secretKey: archiveSettings.secretKey,
        }),
      });
      const responseBody = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(responseBody?.error || "Failed to start batch upload");
      invalidate();
      toast({
        title: `${selectedArchiveFiles.length} file(s) uploading to Archive.org`,
        description: `All files will appear under archive.org/details/${identifier}`,
      });
      setSelectedIds(new Set());
    } catch (e: any) {
      toast({ title: "Bulk archive failed", description: e?.message, variant: "destructive" });
    }
  };

  const cleanupOldFiles = async () => {
    if (!confirm("Remove TXT files and temporary MP3 files unused for 30+ days? Completed files in your library will be kept.")) return;
    setCleaning(true);
    try {
      const response = await fetch(apiUrl("/api/files/cleanup"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ olderThanDays: 30 }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data?.error || "Cleanup failed");
      invalidate();
      toast({
        title: data.deletedCount ? "Storage cleaned" : "Nothing to clean",
        description: data.deletedCount
          ? `${data.deletedCount} file(s) removed · ${formatBytes(data.deletedBytes)} freed`
          : "No unused TXT or temporary MP3 files older than 30 days were found.",
      });
    } catch (e: any) {
      toast({ title: "Cleanup failed", description: e?.message, variant: "destructive" });
    } finally {
      setCleaning(false);
    }
  };

  const saveSettings = async () => {
    if (!settingsForm.accessKey || !settingsForm.secretKey) {
      toast({ title: "Both keys are required", variant: "destructive" });
      return;
    }
    try {
      await archiveSettings.save(settingsForm.accessKey, settingsForm.secretKey);
      setSettingsDialog(false);
      toast({ title: "Archive.org API keys saved" });
    } catch (e: any) {
      toast({ title: "Could not save Archive.org keys", description: e?.message, variant: "destructive" });
    }
  };

  const selectedArchiveCount = files.filter(f =>
    selectedIds.has(f.id) && (f.type === "mp3" || f.type === "zip"),
  ).length;

  return (
    <Card className="w-full shadow-sm card-glow">
      <CardHeader className="pb-3 border-b border-border/50">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <CardTitle className="text-lg font-bold flex items-center gap-2">
              <FileAudio className="w-5 h-5 text-primary" />
              Completed Audio Files
            </CardTitle>
            <CardDescription className="mt-1">
              {stats ? `${stats.fileCount} files • ${formatBytes(stats.totalBytes)} used` : ""}
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="ghost" size="sm" className="w-8 h-8 p-0"
              title="Archive.org Settings"
              onClick={() => {
                setSettingsForm({ accessKey: archiveSettings.accessKey, secretKey: archiveSettings.secretKey });
                setSettingsDialog(true);
              }}
            >
              <Settings className={`w-4 h-4 ${archiveSettings.hasKeys ? "text-green-600" : "text-muted-foreground"}`} />
            </Button>
            <Button
              variant="outline" size="sm" onClick={cleanupOldFiles} disabled={cleaning}
              className="bg-background"
              title="Remove unused temporary TXT and MP3 files older than 30 days"
            >
              {cleaning ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <Eraser className="w-4 h-4 mr-1.5 text-secondary" />}
              <span className="hidden sm:inline">Clean storage</span>
              <span className="sm:hidden">Clean</span>
            </Button>

            <Button variant="outline" size="sm" onClick={toggleSelectAll} className="bg-background">
              {selectedIds.size === files.length && files.length > 0
                ? <><CheckSquare className="w-4 h-4 mr-1.5" /> Deselect All</>
                : <><Square className="w-4 h-4 mr-1.5" /> Select All</>
              }
            </Button>

            {selectedIds.size > 0 && (
              <>
                {selectedArchiveCount > 0 && (
                  <Button
                    variant="outline" size="sm"
                    onClick={() => setBulkArchiveDialog({
                      isOpen: true,
                      identifier: "kitabsawt-collection",
                      title: "TTS Coffee Audio Collection",
                      description: "",
                    })}
                    className="bg-background"
                  >
                    <Archive className="w-4 h-4 mr-1.5 text-blue-600 dark:text-blue-400" />
                    Send to Archive ({selectedArchiveCount})
                  </Button>
                )}
                {selectedArchiveCount > 1 && (
                  <Button variant="outline" size="sm" onClick={handleBulkZip} className="bg-background">
                    <FolderArchive className="w-4 h-4 mr-1.5 text-blue-600" /> Zip
                  </Button>
                )}
                <Button
                  variant="outline" size="sm" onClick={handleBulkDelete}
                  className="text-destructive hover:bg-destructive/10 border-destructive/20 bg-background"
                >
                  <Trash2 className="w-4 h-4 mr-1.5" /> Delete ({selectedIds.size})
                </Button>
              </>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="pt-0 p-0">
        <div className="divide-y divide-border/50">
          {files.length === 0 && (
            <div className="px-6 py-10 text-center">
              <FolderArchive className="w-8 h-8 mx-auto mb-2 text-muted-foreground/60" />
              <p className="text-sm font-medium text-foreground">No completed files yet</p>
              <p className="text-xs text-muted-foreground mt-1">Your generated audio will appear here.</p>
            </div>
          )}
          {files.map(file => {
            const isSelected = selectedIds.has(file.id);
            const isMp3 = file.type === "mp3";
            const isTxt = file.type === "txt";
            const isPlaying = playingId === file.id;

            return (
              <div key={file.id} className={`transition-colors ${isSelected ? "bg-primary/5" : "hover:bg-muted/20"}`}>
                <div className="flex flex-col md:flex-row md:items-center justify-between px-4 py-3 gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <button onClick={() => toggleSelect(file.id)} className="text-muted-foreground hover:text-primary shrink-0">
                      {isSelected
                        ? <CheckSquare className="w-4 h-4 text-primary" />
                        : <Square className="w-4 h-4" />}
                    </button>
                    <div className={`flex items-center justify-center w-9 h-9 rounded-lg shrink-0 ${isTxt ? "bg-secondary/10 text-secondary" : "bg-primary/10 text-primary"}`}>
                      {isMp3 ? <FileAudio className="w-4 h-4" /> : isTxt ? <FileText className="w-4 h-4" /> : <FolderArchive className="w-4 h-4" />}
                    </div>
                    <div className="min-w-0">
                      <h4 className="font-medium text-sm text-foreground truncate" dir="auto">{file.name}</h4>
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground mt-0.5 flex-wrap">
                        <span>{formatBytes(file.size)}</span>
                        <span>•</span>
                        <span>{new Date(file.createdAt).toLocaleDateString()}</span>
                        <Badge variant="secondary" className="text-[10px] px-1.5 py-0 h-4">
                          {file.type.toUpperCase()}
                        </Badge>
                        {file.archiveStatus === "uploading" && (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-4 border-blue-200 text-blue-700 bg-blue-50 flex items-center gap-1">
                            <Loader2 className="w-2.5 h-2.5 animate-spin" />
                            Uploading{file.archiveProgress ? ` ${Math.round(file.archiveProgress)}%` : ""}
                          </Badge>
                        )}
                        {file.archiveStatus === "done" && (
                          <Badge variant="outline" className="text-[10px] px-1.5 py-0 h-4 border-green-200 text-green-700 bg-green-50">
                            Archived
                          </Badge>
                        )}
                        {file.archiveStatus === "failed" && (
                          <Badge
                            variant="outline"
                            title={file.archiveError ?? "Archive upload failed"}
                            className="text-[10px] px-1.5 py-0 h-4 border-red-200 text-red-700 bg-red-50 dark:border-red-800 dark:text-red-200 dark:bg-red-950/30"
                          >
                            Archive Failed
                          </Badge>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1 pl-12 md:pl-0 shrink-0">
                    {isMp3 && (
                      <Button
                        variant="ghost" size="sm" className="w-8 h-8 p-0"
                        title={isPlaying ? "Pause" : "Play"}
                        onClick={() => setPlayingId(isPlaying ? null : file.id)}
                      >
                        {isPlaying
                          ? <Pause className="w-4 h-4 text-primary" />
                          : <Play className="w-4 h-4 text-muted-foreground hover:text-primary" />}
                      </Button>
                    )}
                    <Button
                      variant="ghost" size="sm" className="w-8 h-8 p-0" asChild
                      title={`Download (${formatBytes(file.size)})`}
                    >
                      <a
                        href={apiUrl(`/api/files/${file.id}/download`)}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Download ${file.name} (${formatBytes(file.size)})`}
                      >
                        <Download className="w-4 h-4 text-muted-foreground hover:text-primary" />
                      </a>
                    </Button>
                    <Button
                      variant="ghost" size="sm" className="w-8 h-8 p-0" title="Rename"
                      onClick={() => setRenameDialog({ isOpen: true, id: file.id, name: file.name })}
                    >
                      <Edit2 className="w-4 h-4 text-muted-foreground hover:text-primary" />
                    </Button>
                    {file.archiveStatus === "done" && file.archiveUrl ? (
                      <Button variant="ghost" size="sm" className="w-8 h-8 p-0" asChild title="View on Archive.org">
                        <a href={file.archiveUrl} target="_blank" rel="noopener noreferrer">
                          <ExternalLink className="w-4 h-4 text-green-600 hover:text-green-700" />
                        </a>
                      </Button>
                    ) : file.archiveStatus !== "uploading" && (
                      <Button
                        variant="ghost" size="sm" className="w-8 h-8 p-0" title="Upload to Archive.org"
                        onClick={() => setArchiveDialog({
                          isOpen: true, id: file.id,
                          title: file.name.replace(/\.mp3$/i, ""),
                          identifier: `kitabsawt-${file.id.substring(0, 8)}`,
                          description: "",
                        })}
                      >
                        <Archive className="w-4 h-4 text-muted-foreground hover:text-blue-600" />
                      </Button>
                    )}
                    <Button
                      variant="ghost" size="sm" className="w-8 h-8 p-0" title="Delete"
                      onClick={() => handleDelete(file.id)}
                    >
                      <Trash2 className="w-4 h-4 text-muted-foreground hover:text-destructive" />
                    </Button>
                  </div>
                </div>

                {/* Inline audio player */}
                {isPlaying && isMp3 && (
                  <div className="px-4 pb-3 pl-16">
                    <audio
                      key={file.id}
                      controls
                      autoPlay
                      className="w-full h-9"
                      src={apiUrl(`/api/files/${file.id}/stream`)}
                      onEnded={() => setPlayingId(null)}
                    />
                  </div>
                )}

                {/* Archive upload progress bar */}
                {file.archiveStatus === "uploading" && file.archiveProgress != null && (
                  <div className="px-4 pb-3 pl-16">
                    <Progress value={file.archiveProgress} className="h-1.5" />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </CardContent>

      {/* Rename */}
      <Dialog open={renameDialog.isOpen} onOpenChange={(o) => setRenameDialog(p => ({ ...p, isOpen: o }))}>
        <DialogContent>
          <DialogHeader><DialogTitle>Rename File</DialogTitle></DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label>File Name</Label>
              <Input
                value={renameDialog.name}
                onChange={e => setRenameDialog(p => ({ ...p, name: e.target.value }))}
                dir="auto"
                onKeyDown={e => e.key === "Enter" && submitRename()}
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameDialog(p => ({ ...p, isOpen: false }))}>Cancel</Button>
            <Button onClick={submitRename}>Save</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single archive */}
      <Dialog open={archiveDialog.isOpen} onOpenChange={(o) => setArchiveDialog(p => ({ ...p, isOpen: o }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Upload to Internet Archive</DialogTitle>
            <DialogDescription>
              Arabic title and filename are preserved in metadata.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            {!archiveSettings.hasKeys && (
              <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-3">
                No API keys saved. Click the gear icon at the top to add them.
              </div>
            )}
            <div className="space-y-2">
              <Label>Item Identifier</Label>
              <Input
                value={archiveDialog.identifier}
                onChange={e => setArchiveDialog(p => ({ ...p, identifier: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") }))}
                placeholder="kitabsawt-my-book"
              />
              <p className="text-xs text-muted-foreground">Used in the archive.org URL — letters, numbers, dashes only.</p>
            </div>
            <div className="space-y-2">
              <Label>Title</Label>
              <Input value={archiveDialog.title} onChange={e => setArchiveDialog(p => ({ ...p, title: e.target.value }))} dir="auto" />
            </div>
            <div className="space-y-2">
              <Label>Description (optional)</Label>
              <Input value={archiveDialog.description} onChange={e => setArchiveDialog(p => ({ ...p, description: e.target.value }))} dir="auto" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setArchiveDialog(p => ({ ...p, isOpen: false }))}>Cancel</Button>
            <Button onClick={submitArchive}>Start Upload</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk archive — ONE identifier for ALL selected files */}
      <Dialog open={bulkArchiveDialog.isOpen} onOpenChange={(o) => setBulkArchiveDialog(p => ({ ...p, isOpen: o }))}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send {selectedArchiveCount} File(s) to Archive.org</DialogTitle>
            <DialogDescription>
              All files will be uploaded into a single item on Archive.org, appearing on one page.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            {!archiveSettings.hasKeys && (
              <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-md p-3">
                Archive.org API keys not configured. Please add them in Settings (gear icon).
              </div>
            )}
            <div className="space-y-2">
              <Label>Item Identifier</Label>
              <Input
                value={bulkArchiveDialog.identifier}
                onChange={e => setBulkArchiveDialog(p => ({ ...p, identifier: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-") }))}
                placeholder="my-collection-2024"
              />
              <p className="text-xs text-muted-foreground">
                All files appear at: archive.org/details/<strong>{bulkArchiveDialog.identifier || "…"}</strong>
              </p>
            </div>
            <div className="space-y-2">
              <Label>Collection Title</Label>
              <Input
                value={bulkArchiveDialog.title}
                onChange={e => setBulkArchiveDialog(p => ({ ...p, title: e.target.value }))}
                dir="auto"
              />
            </div>
            <div className="space-y-2">
              <Label>Description (optional)</Label>
              <Input
                value={bulkArchiveDialog.description}
                onChange={e => setBulkArchiveDialog(p => ({ ...p, description: e.target.value }))}
                dir="auto"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setBulkArchiveDialog(p => ({ ...p, isOpen: false }))}>Cancel</Button>
            <Button onClick={submitBulkArchive} disabled={!archiveSettings.hasKeys || !bulkArchiveDialog.identifier || !bulkArchiveDialog.title}>
              Upload All to One Item
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Settings */}
      <Dialog open={settingsDialog} onOpenChange={setSettingsDialog}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Archive.org API Settings</DialogTitle>
            <DialogDescription>
              Get your S3-like API keys from{" "}
              <a href="https://archive.org/account/s3.php" target="_blank" rel="noopener noreferrer" className="text-primary underline">
                archive.org/account/s3.php
              </a>.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-4">
            <div className="space-y-2">
              <Label>Access Key</Label>
              <Input
                value={settingsForm.accessKey}
                onChange={e => setSettingsForm(p => ({ ...p, accessKey: e.target.value }))}
                placeholder="Access Key"
                autoComplete="off"
              />
            </div>
            <div className="space-y-2">
              <Label>Secret Key</Label>
              <Input
                type="password"
                value={settingsForm.secretKey}
                onChange={e => setSettingsForm(p => ({ ...p, secretKey: e.target.value }))}
                placeholder="Secret Key"
                autoComplete="off"
              />
            </div>
            {archiveSettings.hasKeys && (
              <p className="text-xs text-green-600">API keys are currently saved and active.</p>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setSettingsDialog(false)}>Cancel</Button>
            <Button onClick={saveSettings}>Save Keys</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
