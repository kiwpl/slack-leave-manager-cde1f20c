import React, { createContext, useContext, useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { isAuthRetryableFetchError } from "@supabase/supabase-js";
import type { User, Session } from "@supabase/supabase-js";
import type { Enums } from "@/integrations/supabase/types";

type AppRole = Enums<"app_role">;

interface Profile {
  id: string;
  full_name: string;
  email: string;
  slack_user_id: string | null;
  status: Enums<"user_status">;
  department: string | null;
  created_at: string;
  updated_at: string;
}

interface AuthContextType {
  user: User | null;
  session: Session | null;
  profile: Profile | null;
  roles: AppRole[];
  loading: boolean;
  signOut: () => Promise<void>;
  signIn: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string, fullName: string) => Promise<{ error: Error | null }>;
  hasRole: (role: AppRole) => boolean;
  hasAnyRole: (roles: AppRole[]) => boolean;
  isAdmin: boolean;
  isManager: boolean;
  refreshProfile: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// How long to wait before asking again when the sign-in server can't be reached.
const SESSION_RETRY_MS = 3000;

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [roles, setRoles] = useState<AppRole[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchProfile = async (userId: string) => {
    const { data: profileData } = await supabase
      .from("profiles")
      .select("*")
      .eq("id", userId)
      .single();
    setProfile(profileData as Profile | null);

    const { data: rolesData } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId);
    setRoles(rolesData?.map((r) => r.role) || []);
  };

  const refreshProfile = async () => {
    if (user) await fetchProfile(user.id);
  };

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      async (event, session) => {
        // When the app opens, "no session" can also mean the sign-in server
        // could not be reached. loadSession below can tell the two apart.
        if (event === "INITIAL_SESSION" && !session) return;
        clearTimeout(retryTimer);
        setSession(session);
        setUser(session?.user ?? null);
        if (session?.user) {
          setTimeout(() => fetchProfile(session.user.id), 0);
        } else {
          setProfile(null);
          setRoles([]);
        }
        setLoading(false);
      }
    );

    const loadSession = async () => {
      let session: Session | null = null;
      try {
        const { data, error } = await supabase.auth.getSession();
        if (cancelled) return;
        if (!data.session && error && isAuthRetryableFetchError(error)) {
          // The saved sign-in is still on this device; only the server could
          // not be reached. Keep the loading screen and ask again, instead of
          // sending a signed-in person to the login page.
          retryTimer = setTimeout(loadSession, SESSION_RETRY_MS);
          return;
        }
        session = data.session;
      } catch {
        if (cancelled) return;
      }
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) {
        fetchProfile(session.user.id);
      }
      setLoading(false);
    };
    loadSession();

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      subscription.unsubscribe();
    };
  }, []);

  const signIn = async (email: string, password: string) => {
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    return { error: error as Error | null };
  };

  const signUp = async (email: string, password: string, fullName: string) => {
    const { error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { full_name: fullName } },
    });
    return { error: error as Error | null };
  };

  const signOut = async () => {
    // "local" signs out this device only. The default ("global") also signs
    // the person out on their phone and every other device.
    await supabase.auth.signOut({ scope: "local" });
    setUser(null);
    setSession(null);
    setProfile(null);
    setRoles([]);
  };

  const hasRole = (role: AppRole) => roles.includes(role);
  const hasAnyRole = (r: AppRole[]) => r.some((role) => roles.includes(role));
  const isAdmin = hasAnyRole(["admin", "superadmin"]);
  const isManager = hasAnyRole(["manager", "office_manager", "admin", "superadmin"]);

  return (
    <AuthContext.Provider
      value={{
        user, session, profile, roles, loading,
        signOut, signIn, signUp,
        hasRole, hasAnyRole, isAdmin, isManager, refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
