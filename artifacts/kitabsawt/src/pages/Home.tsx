import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react";
import { CreateJobForm } from "@/components/CreateJobForm";
import { JobsSection } from "@/components/JobsSection";
import { SettingsDialog } from "@/components/SettingsDialog";
import { APP_VERSION } from "@/app-version";
import { apiUrl } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { Headphones, Moon, Sun, Pencil, Check, X, Settings, LogOut } from "lucide-react";

const FilesSection = lazy(async () => {
  const module = await import("@/components/FilesSection");
  return { default: module.FilesSection };
});

const ActivityLog = lazy(async () => {
  const module = await import("@/components/ActivityLog");
  return { default: module.ActivityLog };
});

function DeferredSection({
  children,
  label,
  minHeight,
}: {
  children: ReactNode;
  label: string;
  minHeight: number;
}) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    if (!("IntersectionObserver" in window)) {
      setShouldLoad(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setShouldLoad(true);
          observer.disconnect();
        }
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(section);
    return () => observer.disconnect();
  }, []);

  const placeholder = (
    <div
      role="status"
      aria-label={`Loading ${label}`}
      className="animate-pulse rounded-xl border border-border/50 bg-card/40 p-4"
      style={{ minHeight }}
    >
      <div className="h-4 w-32 rounded bg-muted/70" />
      <div className="mt-4 h-9 w-full rounded bg-muted/40" />
    </div>
  );

  return (
    <div ref={sectionRef} aria-busy={!shouldLoad}>
      {shouldLoad ? (
        <Suspense fallback={placeholder}>{children}</Suspense>
      ) : (
        placeholder
      )}
    </div>
  );
}

function ThemeToggle() {
  const [isDark, setIsDark] = useState(() =>
    document.documentElement.classList.contains("dark"),
  );

  const toggleTheme = () => {
    const next = !isDark;
    document.documentElement.classList.toggle("dark", next);
    localStorage.setItem("kitabsawt-theme", next ? "dark" : "light");
    setIsDark(next);
  };

  return (
    <button
      type="button"
      onClick={toggleTheme}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
      className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border/70 bg-card/70 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {isDark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </button>
  );
}

const DEFAULT_PROFILE_ARCHIVE_URL = "https://archive.org/";

export function Home() {
  const auth = useAuth();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [profileUrl, setProfileUrl] = useState(
    () => localStorage.getItem("kitabsawt-profile-archive") || DEFAULT_PROFILE_ARCHIVE_URL,
  );
  const [profileDraft, setProfileDraft] = useState(profileUrl);
  const [editingProfile, setEditingProfile] = useState(false);

  useEffect(() => {
    fetch(apiUrl("/api/settings"))
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        if (data?.profileArchiveUrl) {
          setProfileUrl(data.profileArchiveUrl);
          setProfileDraft(data.profileArchiveUrl);
          localStorage.setItem("kitabsawt-profile-archive", data.profileArchiveUrl);
        }
      })
      .catch(() => {});
  }, []);

  const saveProfileUrl = async () => {
    const nextUrl = profileDraft.trim();
    if (!/^https?:\/\//i.test(nextUrl)) return;
    try {
      const response = await fetch(apiUrl("/api/settings"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profileArchiveUrl: nextUrl }),
      });
      if (!response.ok) return;
      setProfileUrl(nextUrl);
      localStorage.setItem("kitabsawt-profile-archive", nextUrl);
      setEditingProfile(false);
    } catch {
      // Keep the existing link when the settings request cannot be saved.
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground pb-6">
      <header className="bg-background/85 backdrop-blur-xl border-b border-border/60 sticky top-0 z-10 shadow-sm shadow-primary/5">
        <div className="container mx-auto px-4 h-14 flex items-center gap-3">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-primary to-secondary flex items-center justify-center text-white shadow-sm shadow-primary/30">
            <Headphones className="w-4 h-4" />
          </div>
          <h1 className="text-lg font-extrabold tracking-tight bg-gradient-to-r from-primary to-secondary bg-clip-text text-transparent">
            TTS Coffee
          </h1>
          <span className="text-[11px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-bold tracking-wide">
            TTS
          </span>
          <span
            className="text-[10px] text-muted-foreground font-medium"
            aria-label={`Version ${APP_VERSION}`}
            title={`Version ${APP_VERSION}`}
          >
            v{APP_VERSION}
          </span>
          <div className="ml-auto flex items-center gap-2">
            {auth.enabled && auth.authenticated && (
              <button
                type="button"
                onClick={() => void auth.logout()}
                aria-label="Sign out"
                title="Sign out"
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border/70 bg-card/70 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <LogOut className="h-4 w-4" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              aria-label="Open settings"
              title="Settings"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-border/70 bg-card/70 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <Settings className="h-4 w-4" />
            </button>
            <ThemeToggle />
          </div>
        </div>
      </header>

      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />

      <main className="container mx-auto px-3 sm:px-4 pt-6 max-w-5xl space-y-5 animate-in fade-in slide-in-from-bottom-4 duration-500 ease-out">
        <CreateJobForm />
        <JobsSection />
        <DeferredSection label="files" minHeight={200}>
          <FilesSection />
        </DeferredSection>
        <DeferredSection label="activity log" minHeight={56}>
          <ActivityLog />
        </DeferredSection>
      </main>

      <footer className="container mx-auto max-w-5xl px-4 pt-8 text-xs text-muted-foreground">
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 border-t border-border/60 pt-5">
          <span>TTS Coffee · fast, private text-to-audio conversion</span>
          {editingProfile ? (
            <div className="flex items-center gap-1.5 w-full sm:w-auto">
              <input
                value={profileDraft}
                onChange={event => setProfileDraft(event.target.value)}
                onKeyDown={event => event.key === "Enter" && saveProfileUrl()}
                placeholder="https://archive.org/..."
                aria-label="Profile Archive URL"
                className="h-8 min-w-0 sm:w-72 rounded-md border border-input bg-card px-2.5 text-xs text-foreground outline-none focus:ring-2 focus:ring-ring"
              />
              <button
                type="button"
                onClick={saveProfileUrl}
                disabled={!/^https?:\/\//i.test(profileDraft.trim())}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md text-primary hover:bg-accent disabled:opacity-40"
                aria-label="Save Profile Archive URL"
              >
                <Check className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => { setProfileDraft(profileUrl); setEditingProfile(false); }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-md hover:bg-accent"
                aria-label="Cancel editing Profile Archive URL"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <a
                href={profileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="font-semibold text-primary hover:underline"
              >
                Profile Archive
              </a>
              <button
                type="button"
                onClick={() => setEditingProfile(true)}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
                aria-label="Edit Profile Archive URL"
                title="Edit Profile Archive URL"
              >
                <Pencil className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </div>
      </footer>
    </div>
  );
}
