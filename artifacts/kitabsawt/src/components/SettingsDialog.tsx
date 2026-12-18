import { useEffect, useState } from "react";
import { CheckCircle2, Info, Loader2, LogOut, Lock, Settings, Shield } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { APP_VERSION } from "@/app-version";
import { useToast } from "@/hooks/use-toast";
import { apiUrl } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";

const MIN_PASSWORD_LENGTH = 4;

export function SettingsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { toast } = useToast();
  const auth = useAuth();
  const [tab, setTab] = useState("general");
  const [enabledDraft, setEnabledDraft] = useState(auth.enabled);
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setEnabledDraft(auth.enabled);
    setNewPassword("");
    setConfirmPassword("");
    setError("");
  }, [open, auth.enabled]);

  const saveSecurity = async () => {
    setError("");
    const trimmedPassword = newPassword;
    if (enabledDraft && !auth.hasPassword && !trimmedPassword) {
      setError("Set a password before enabling protection.");
      return;
    }
    if (enabledDraft && trimmedPassword) {
      if (trimmedPassword.length < MIN_PASSWORD_LENGTH) {
        setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        return;
      }
      if (trimmedPassword !== confirmPassword) {
        setError("The passwords do not match.");
        return;
      }
    }

    setSaving(true);
    try {
      const response = await fetch(apiUrl("/api/auth/password"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: enabledDraft,
          ...(enabledDraft && trimmedPassword ? { password: trimmedPassword } : {}),
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(data?.error || "Failed to save security settings.");
        return;
      }
      await auth.refresh();
      setNewPassword("");
      setConfirmPassword("");
      toast({
        title: data.enabled
          ? trimmedPassword
            ? "Password protection enabled and password updated"
            : "Password protection enabled"
          : "Password protection disabled",
      });
    } catch {
      setError("Unable to reach the server.");
    } finally {
      setSaving(false);
    }
  };

  const handleLogout = async () => {
    await auth.logout();
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Settings className="h-5 w-5 text-primary" />
            Settings
          </DialogTitle>
          <DialogDescription>
            Manage application information and website access.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="general" className="gap-1.5">
              <Info className="h-3.5 w-3.5" />
              Settings
            </TabsTrigger>
            <TabsTrigger value="security" className="gap-1.5">
              <Shield className="h-3.5 w-3.5" />
              Security
            </TabsTrigger>
          </TabsList>

          <TabsContent value="general" className="mt-4 space-y-4">
            <div className="rounded-lg border border-border/70 bg-card/60 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-semibold">TTS Coffee</p>
                  <p className="text-xs text-muted-foreground">Version {APP_VERSION}</p>
                </div>
                <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-bold text-primary">
                  Production
                </span>
              </div>
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                Conversion preferences such as voice, quality, and formatting are saved
                automatically from the conversion form. Archive.org credentials can be managed
                from the Files section.
              </p>
            </div>
          </TabsContent>

          <TabsContent value="security" className="mt-4 space-y-4">
            <div className="flex items-start justify-between gap-4 rounded-lg border border-border/70 bg-card/60 p-4">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Lock className="h-4 w-4 text-primary" />
                  <p className="text-sm font-semibold">Password protection</p>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Require a password before anyone can use the website or access its API.
                </p>
                <p className="text-xs font-medium text-muted-foreground">
                  Status:{" "}
                  <span className={auth.enabled ? "text-green-600" : "text-muted-foreground"}>
                    {auth.enabled ? "Enabled" : "Disabled"}
                  </span>
                </p>
              </div>
              <Switch
                checked={enabledDraft}
                onCheckedChange={setEnabledDraft}
                aria-label="Enable password protection"
              />
            </div>

            {enabledDraft && (
              <div className="space-y-3 rounded-lg border border-border/70 p-4">
                <div className="space-y-1.5">
                  <Label htmlFor="settings-new-password">
                    {auth.hasPassword ? "New password" : "Password"}
                  </Label>
                  <Input
                    id="settings-new-password"
                    type="password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    placeholder={
                      auth.hasPassword ? "Leave empty to keep current password" : "At least 4 characters"
                    }
                    autoComplete="new-password"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="settings-confirm-password">Confirm password</Label>
                  <Input
                    id="settings-confirm-password"
                    type="password"
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    placeholder="Repeat the password"
                    autoComplete="new-password"
                  />
                </div>
                <p className="text-[11px] text-muted-foreground">
                  Changing the password signs out other browsers.
                </p>
              </div>
            )}

            {error && (
              <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </p>
            )}

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <Button type="button" onClick={saveSecurity} disabled={saving}>
                {saving ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Saving...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="h-4 w-4" />
                    {enabledDraft
                      ? auth.hasPassword
                        ? "Save security settings"
                        : "Enable protection"
                      : "Disable protection"}
                  </>
                )}
              </Button>
              {auth.enabled && auth.authenticated && (
                <Button type="button" variant="outline" onClick={handleLogout}>
                  <LogOut className="h-4 w-4" />
                  Sign out
                </Button>
              )}
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
