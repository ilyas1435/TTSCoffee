import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { apiUrl } from "@/lib/api";

interface AuthState {
  loading: boolean;
  enabled: boolean;
  hasPassword: boolean;
  authenticated: boolean;
}

interface LoginResult {
  ok: boolean;
  error?: string;
}

interface AuthContextValue extends AuthState {
  login: (password: string) => Promise<LoginResult>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    loading: true,
    enabled: false,
    hasPassword: false,
    authenticated: false,
  });

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(apiUrl("/api/auth/status"), {
        credentials: "same-origin",
        cache: "no-store",
      });
      if (!response.ok) throw new Error("Failed to load security status");
      const data = await response.json();
      setState({
        loading: false,
        enabled: Boolean(data.enabled),
        hasPassword: Boolean(data.hasPassword),
        authenticated: Boolean(data.authenticated),
      });
    } catch {
      setState((previous) => ({ ...previous, loading: false }));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const login = useCallback(async (password: string): Promise<LoginResult> => {
    try {
      const response = await fetch(apiUrl("/api/auth/login"), {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        return { ok: false, error: data?.error || "Login failed" };
      }
      setState((previous) => ({
        ...previous,
        loading: false,
        enabled: Boolean(data.enabled),
        authenticated: true,
      }));
      return { ok: true };
    } catch {
      return { ok: false, error: "Unable to reach the server" };
    }
  }, []);

  const logout = useCallback(async () => {
    try {
      await fetch(apiUrl("/api/auth/logout"), {
        method: "POST",
        credentials: "same-origin",
      });
    } finally {
      setState((previous) => ({
        ...previous,
        authenticated: !previous.enabled,
      }));
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, login, logout, refresh }),
    [state, login, logout, refresh],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used within AuthProvider");
  return context;
}
