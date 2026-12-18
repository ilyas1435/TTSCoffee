import { useState, useRef, useEffect } from "react";
import { useCreateJob, useListVoices, useUploadJob, useGetQueueStatus } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { UploadCloud, FileText, Settings2, Play, ChevronDown, X, File } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useQueryClient } from "@tanstack/react-query";
import { apiUrl } from "@/lib/api";

const VOICE_LOADING = "__loading__";

const DEFAULT_OPTIONS = {
  voice: VOICE_LOADING,
  language: "ar" as "ar" | "en",
  speedRate: 1,
  pitch: "+0Hz",
  bitrate: "24k" as "16k" | "24k" | "32k" | "48k" | "64k" | "96k" | "128k" | "192k" | "256k" | "320k",
  channels: "mono" as "mono" | "stereo",
  encodingMode: "abr" as "cbr" | "abr" | "vbr",
  sampleRate: 22050,
  chunkMaxChars: 35000,
  enableFormatting: true,
  removeTashkeel: false,
  normalizeArabic: true,
  sampleOnly: false,
  pagesPerFile: 0,
  speakTitle: false,
};

function autoTitle(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.slice(0, 20) + (clean.length > 20 ? "..." : "");
}

export function CreateJobForm({ onSettingsLoaded }: { onSettingsLoaded?: () => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState("upload");
  const { data: voices } = useListVoices();
  const createMutation = useCreateJob();
  const uploadMutation = useUploadJob();
  const { data: queueStatus, refetch: refetchQueue } = useGetQueueStatus();

  const [files, setFiles] = useState<File[]>([]);
  const [text, setText] = useState("");
  const [title, setTitle] = useState("");
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [settingsReady, setSettingsReady] = useState(false);

  const [options, setOptions] = useState(DEFAULT_OPTIONS);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const queueIsBusy = Boolean(queueStatus && (queueStatus.running > 0 || queueStatus.queued > 0));

  useEffect(() => {
    if (!queueIsBusy) return undefined;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void refetchQueue();
    }, 7000);
    return () => clearInterval(id);
  }, [queueIsBusy, refetchQueue]);

  useEffect(() => {
    fetch(apiUrl("/api/settings"))
      .then(r => r.json().catch(() => ({})))
      .then(data => {
        const co = data?.conversionOptions;
        if (co && typeof co === "object" && Object.keys(co).length > 0) {
          const cleaned: any = {};
          const allowed = ["voice","language","speedRate","pitch","bitrate","channels","encodingMode","sampleRate","chunkMaxChars","enableFormatting","removeTashkeel","normalizeArabic","sampleOnly","speakTitle"];
          for (const k of allowed) { if (k in co) cleaned[k] = co[k]; }
          setOptions(prev => ({ ...prev, ...cleaned }));
        }
        setSettingsReady(true);
        onSettingsLoaded?.();
      })
      .catch(() => {
        setSettingsReady(true);
        onSettingsLoaded?.();
      });
  }, []);

  useEffect(() => {
    if (voices && voices.length > 0 && options.voice === VOICE_LOADING) {
      const langVoices = voices.filter(v => v.locale?.startsWith(options.language));
      const pick = langVoices[0] ?? voices[0];
      if (pick) setOptions(prev => ({ ...prev, voice: pick.id }));
    }
  }, [voices]);

  useEffect(() => {
    if (voices && voices.length > 0) {
      const langVoices = voices.filter(v => v.locale?.startsWith(options.language));
      const pick = langVoices[0];
      if (pick) setOptions(prev => ({ ...prev, voice: pick.id }));
      setOptions(prev => ({ ...prev, normalizeArabic: options.language === "ar" }));
    }
  }, [options.language]);

  useEffect(() => {
    if (!settingsReady || options.voice === VOICE_LOADING) return;
    const t = setTimeout(() => {
      fetch(apiUrl("/api/settings"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversionOptions: { ...options, tashkeelPreferenceVersion: 1 },
        }),
      }).catch(() => {});
    }, 800);
    return () => clearTimeout(t);
  }, [options, settingsReady]);

  const addFiles = (incoming: FileList | null) => {
    if (!incoming) return;
    const valid: File[] = [];
    const rejected: string[] = [];
    for (let i = 0; i < incoming.length; i++) {
      const f = incoming[i];
      if (f.name.toLowerCase().endsWith(".txt")) {
        valid.push(f);
      } else {
        rejected.push(f.name);
      }
    }
    if (rejected.length > 0) {
      toast({ title: `Skipped ${rejected.length} non-.txt file(s)`, variant: "destructive" });
    }
    if (valid.length > 0) {
      setFiles(prev => [...prev, ...valid]);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (uploading) return;
    addFiles(e.dataTransfer.files);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    addFiles(e.target.files);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const removeFile = (idx: number) => {
    setFiles(prev => prev.filter((_, i) => i !== idx));
  };

  const reset = () => {
    setFiles([]);
    setText("");
    setTitle("");
    setUploadProgress(0);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const handleSubmit = async (sampleOnly = false) => {
    const finalOptions = { ...options, sampleOnly };

    try {
      if (tab === "upload") {
        if (files.length === 0) {
          toast({ title: "No files selected", variant: "destructive" });
          return;
        }
        setUploading(true);
        setUploadProgress(0);

        const fd = new FormData();
        fd.append("options", JSON.stringify(finalOptions));
        fd.append("title", title.trim());
        for (const f of files) fd.append("files", f);

        const res = await new Promise<Response>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open("POST", apiUrl("/api/jobs/upload"));
          xhr.upload.addEventListener("progress", (e) => {
            if (e.lengthComputable) {
              setUploadProgress(Math.round((e.loaded / e.total) * 100));
            }
          });
          xhr.addEventListener("load", () => {
            resolve(new Response(xhr.response, { status: xhr.status, statusText: xhr.statusText }));
          });
          xhr.addEventListener("error", () => reject(new Error("Upload failed — network error")));
          xhr.addEventListener("abort", () => reject(new Error("Upload cancelled")));
          xhr.send(fd);
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error((err as any).error ?? `HTTP ${res.status}`);
        }
        const result = await res.json();
        setUploading(false);
        setUploadProgress(100);

        const created = result.count ?? 0;
        const failed = result.failed ?? [];
        if (failed.length > 0) {
          toast({ title: `${created} jobs created, ${failed.length} failed`, description: failed.map((f: any) => `${f.name}: ${f.reason}`).join("; "), variant: "destructive" });
        } else {
          toast({ title: `${created} job(s) created — queued for conversion` });
        }
      } else {
        if (!text.trim()) {
          toast({ title: "Text is required", variant: "destructive" });
          return;
        }
        const jobTitle = title.trim() || autoTitle(text);
        await createMutation.mutateAsync({
          data: {
            title: jobTitle,
            text,
            options: finalOptions,
          },
        });
        toast({ title: "Job created — conversion started" });
      }

      queryClient.invalidateQueries({ queryKey: ["/api/jobs"] });
      void refetchQueue();
      reset();
    } catch (e: any) {
      setUploading(false);
      toast({ title: "Failed to create job", description: e?.message ?? "Unknown error", variant: "destructive" });
    }
  };

  const isPending = uploading || createMutation.isPending || uploadMutation.isPending;
  const filteredVoices = voices?.filter(v => v.locale?.startsWith(options.language)) ?? [];
  const isArabic = options.language === "ar";

  const totalSize = files.reduce((s, f) => s + f.size, 0);

  return (
    <Card className="w-full mb-6 border-t-4 border-t-primary shadow-sm">
      <CardHeader className="px-4 py-4 sm:px-6">
        <div className="flex items-center justify-between">
          <CardTitle className="text-lg sm:text-xl font-bold text-foreground flex items-center gap-2">
            <Settings2 className="w-5 h-5 text-primary shrink-0" />
            Text to Speech
          </CardTitle>
          {queueStatus && (queueStatus.running > 0 || queueStatus.queued > 0) && (
            <span className="text-xs font-medium px-2.5 py-1 rounded-full bg-primary/10 text-primary">
              {queueStatus.running} running / {queueStatus.queued} queued
            </span>
          )}
        </div>
      </CardHeader>
      <CardContent className="px-4 sm:px-6">
        <Tabs value={tab} onValueChange={setTab} className="w-full">
          <TabsList className="grid w-full grid-cols-2 mb-5 bg-muted/50 p-1 h-auto">
            <TabsTrigger value="upload" className="flex items-center justify-center gap-1.5 py-2 data-[state=active]:bg-background data-[state=active]:shadow-sm text-xs sm:text-sm">
              <UploadCloud className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden xs:inline">Upload</span>
              <span className="hidden sm:inline"> .txt</span>
            </TabsTrigger>
            <TabsTrigger value="text" className="flex items-center justify-center gap-1.5 py-2 data-[state=active]:bg-background data-[state=active]:shadow-sm text-xs sm:text-sm">
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden xs:inline">Text</span>
            </TabsTrigger>
          </TabsList>

          <div className="mb-6 space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:gap-4">
              <div className="min-w-0 flex-1 space-y-2">
                <Label htmlFor="title">Job Title <span className="text-muted-foreground font-normal">(optional)</span></Label>
                <Input id="title" value={title} onChange={e => setTitle(e.target.value)} placeholder="Auto-filled from first 20 chars" className="bg-background" dir="auto" />
              </div>
              <div className="flex items-center justify-between gap-2 sm:pb-2">
                <Label htmlFor="speak-title" className="cursor-pointer">Speak title at start</Label>
                <Switch
                  id="speak-title"
                  checked={options.speakTitle}
                  onCheckedChange={(checked) => setOptions(prev => ({ ...prev, speakTitle: checked }))}
                />
              </div>
            </div>

            <TabsContent value="upload" className="mt-0">
              <div
                className={`border-2 border-dashed rounded-lg p-6 sm:p-8 text-center cursor-pointer transition-colors
                  ${files.length > 0 ? "border-primary bg-primary/5" : isDragging ? "border-primary bg-primary/5" : "border-border hover:border-primary/50 bg-background"}`}
                onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={handleDrop}
                onClick={() => { if (!uploading) fileInputRef.current?.click(); }}
              >
                <input type="file" ref={fileInputRef} className="hidden" onChange={handleFileChange} accept=".txt" multiple disabled={uploading} />
                <UploadCloud className={`w-10 h-10 mx-auto mb-4 ${files.length > 0 ? "text-primary" : "text-muted-foreground"}`} />
                {uploading ? (
                  <div className="space-y-2">
                    <p className="font-medium text-foreground">Uploading {files.length} file(s)...</p>
                    <div className="w-full max-w-xs mx-auto h-2 bg-muted rounded-full overflow-hidden">
                      <div className="h-full bg-primary transition-all duration-200 rounded-full" style={{ width: `${uploadProgress}%` }} />
                    </div>
                    <p className="text-sm text-muted-foreground">{uploadProgress}%</p>
                  </div>
                ) : files.length > 0 ? (
                  <div className="text-left space-y-2">
                    <p className="font-medium text-foreground text-center">{files.length} file(s) selected</p>
                    <p className="text-xs text-muted-foreground text-center">{(totalSize / 1024).toFixed(1)} KB total</p>
                    <div className="max-h-40 overflow-y-auto space-y-1 mt-2">
                      {files.map((f, i) => (
                        <div key={`${f.name}-${i}`} className="flex items-center gap-2 bg-background/80 rounded px-2 py-1.5 text-sm">
                          <File className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                          <span className="flex-1 truncate" dir="auto">{f.name}</span>
                          <span className="text-xs text-muted-foreground shrink-0">{(f.size / 1024).toFixed(1)} KB</span>
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); removeFile(i); }}
                            className="p-0.5 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-colors"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div>
                    <p className="font-medium text-foreground">Click or drag files here to upload</p>
                    <p className="text-sm text-muted-foreground mt-1">Supports multiple .txt files</p>
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="text" className="mt-0 space-y-2">
              <Label htmlFor="text">Paste Text</Label>
              <Textarea
                id="text"
                value={text}
                onChange={e => setText(e.target.value)}
                placeholder="Paste your Arabic or English text here..."
                className="min-h-[200px] bg-background"
                dir="auto"
                spellCheck={true}
              />
              <p className="text-xs text-muted-foreground">
                {text.length > 0 && `${text.length.toLocaleString()} characters`}
              </p>
            </TabsContent>
          </div>

          <div className="space-y-4 bg-muted/30 p-4 rounded-lg border border-border/50">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label>Language</Label>
                  <Select value={options.language} onValueChange={(v: "ar" | "en") => setOptions({ ...options, language: v })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ar">Arabic</SelectItem>
                      <SelectItem value="en">English</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Voice</Label>
                  <Select value={options.voice} onValueChange={(v) => setOptions({ ...options, voice: v })}>
                    <SelectTrigger className="bg-background"><SelectValue placeholder="Loading voices..." /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value={VOICE_LOADING} disabled className="hidden">Loading...</SelectItem>
                      {filteredVoices.map(v => <SelectItem key={v.id} value={v.id}>{v.name}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
              </div>

              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="flex justify-between">
                    <Label>Reading Speed</Label>
                    <span className="text-sm text-muted-foreground">{options.speedRate.toFixed(1)}x</span>
                  </div>
                  <Slider
                    value={[options.speedRate]}
                    min={0.5} max={2.0} step={0.1}
                    onValueChange={([v]) => setOptions({ ...options, speedRate: v })}
                  />
                </div>

                <div className="flex items-center justify-between">
                  <div>
                    <Label htmlFor="fmt">Clean Text</Label>
                    <p className="text-xs text-muted-foreground">Replace newlines with spaces (avoids TTS pauses at line breaks)</p>
                  </div>
                  <Switch id="fmt" checked={options.enableFormatting} onCheckedChange={(c) => setOptions({ ...options, enableFormatting: c })} />
                </div>

                {isArabic && (
                  <>
                    <div className="flex items-center justify-between">
                      <div>
                        <Label htmlFor="tashkeel">Remove Tashkeel</Label>
                        <p className="text-xs text-muted-foreground">Off by default; Arabic diacritics are preserved.</p>
                      </div>
                      <Switch id="tashkeel" checked={options.removeTashkeel} onCheckedChange={(c) => setOptions({ ...options, removeTashkeel: c })} />
                    </div>
                    <div className="flex items-center justify-between">
                      <div>
                        <Label htmlFor="normalize">Normalize Arabic</Label>
                        <p className="text-xs text-muted-foreground">Removes tatweel, fixes spacing</p>
                      </div>
                      <Switch id="normalize" checked={options.normalizeArabic} onCheckedChange={(c) => setOptions({ ...options, normalizeArabic: c })} />
                    </div>
                  </>
                )}
              </div>
            </div>

            <Collapsible>
              <CollapsibleTrigger className="flex items-center gap-2 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors py-2 w-full">
                <Settings2 className="w-4 h-4" />
                Audio Settings
                <ChevronDown className="w-4 h-4 ml-auto" />
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-4 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 border-t border-border mt-2">
                <div className="space-y-2">
                  <Label htmlFor="audio-quality-profile">Quality Preset</Label>
                  <Select
                    value={
                      options.bitrate === "24k" &&
                      options.channels === "mono" &&
                      options.encodingMode === "vbr" &&
                      options.sampleRate === 11025
                        ? "speech-24k-vbr"
                        : "custom"
                    }
                    onValueChange={(value) => {
                      if (value === "speech-24k-vbr") {
                        setOptions((previous) => ({
                          ...previous,
                          bitrate: "24k",
                          channels: "mono",
                          encodingMode: "vbr",
                          sampleRate: 11025,
                        }));
                      }
                    }}
                  >
                    <SelectTrigger id="audio-quality-profile" className="bg-background">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="custom" disabled>Custom settings</SelectItem>
                      <SelectItem value="speech-24k-vbr">24 kbps VBR · Mono · 11,025 Hz</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">
                    VBR bitrate varies with the audio; this preset targets about 24 kbps.
                  </p>
                </div>

                <div className="space-y-2">
                  <Label>Bitrate</Label>
                  <Select value={options.bitrate} onValueChange={(v: any) => setOptions({ ...options, bitrate: v })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="16k">16 kbps (smallest)</SelectItem>
                      <SelectItem value="24k">24 kbps</SelectItem>
                      <SelectItem value="32k">32 kbps (recommended)</SelectItem>
                      <SelectItem value="48k">48 kbps</SelectItem>
                      <SelectItem value="64k">64 kbps</SelectItem>
                      <SelectItem value="96k">96 kbps</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Encoding</Label>
                  <Select value={options.encodingMode} onValueChange={(v: any) => setOptions({ ...options, encodingMode: v })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="cbr">CBR — Constant</SelectItem>
                      <SelectItem value="abr">ABR — Average</SelectItem>
                      <SelectItem value="vbr">VBR — Variable (smallest)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Sample Rate</Label>
                  <Select value={String(options.sampleRate)} onValueChange={(v) => setOptions({ ...options, sampleRate: parseInt(v) })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="11025">11,025 Hz</SelectItem>
                      <SelectItem value="16000">16,000 Hz</SelectItem>
                      <SelectItem value="22050">22,050 Hz (recommended)</SelectItem>
                      <SelectItem value="24000">24,000 Hz</SelectItem>
                      <SelectItem value="44100">44,100 Hz</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Channels</Label>
                  <Select value={options.channels} onValueChange={(v: any) => setOptions({ ...options, channels: v })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="mono">Mono (smaller)</SelectItem>
                      <SelectItem value="stereo">Stereo</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Pitch</Label>
                  <Select value={options.pitch} onValueChange={(v) => setOptions({ ...options, pitch: v })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="+0Hz">Default (+0 Hz)</SelectItem>
                      <SelectItem value="+50Hz">Higher (+50 Hz)</SelectItem>
                      <SelectItem value="+100Hz">Much Higher (+100 Hz)</SelectItem>
                      <SelectItem value="-50Hz">Lower (-50 Hz)</SelectItem>
                      <SelectItem value="-100Hz">Much Lower (-100 Hz)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label>Segment size</Label>
                  <Select value={String(options.chunkMaxChars)} onValueChange={(v) => setOptions({ ...options, chunkMaxChars: parseInt(v) })}>
                    <SelectTrigger className="bg-background"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="5000">5,000 chars</SelectItem>
                      <SelectItem value="10000">10,000 chars</SelectItem>
                      <SelectItem value="20000">20,000 chars</SelectItem>
                      <SelectItem value="35000">35,000 chars (default)</SelectItem>
                      <SelectItem value="50000">50,000 chars</SelectItem>
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-muted-foreground">Larger segments = fewer output files.</p>
                </div>
              </CollapsibleContent>
            </Collapsible>
          </div>

          <div className="flex flex-col sm:flex-row justify-end gap-2 sm:gap-3 mt-5">
            <Button
              variant="outline"
              onClick={() => handleSubmit(true)}
              disabled={isPending}
              className="border-primary/20 text-primary hover:bg-primary/5 w-full sm:w-auto order-2 sm:order-1"
            >
              <Play className="w-4 h-4 mr-2 shrink-0" />
              Sample (first 300 chars)
            </Button>
            <Button
              onClick={() => handleSubmit(false)}
              disabled={isPending}
              className="px-6 shadow-md w-full sm:w-auto order-1 sm:order-2"
            >
              {isPending ? "Converting..." : tab === "upload" && files.length > 1 ? `Convert ${files.length} Files` : "Convert to Audio"}
            </Button>
          </div>
        </Tabs>
      </CardContent>
    </Card>
  );
}
