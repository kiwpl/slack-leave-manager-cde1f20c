// Staying signed in: these tests run the real sign-in library and the real
// AuthProvider + ProtectedRoute against a pretend server, so no real backend
// is touched. They cover the two ways a person used to be signed out without
// pressing Sign Out:
//   1. the server could not be reached when the app opened, and
//   2. Sign Out on one device signed out every device.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { createClient } from "@supabase/supabase-js";

// The app's sign-in client is swapped for one that talks to the pretend
// server. Each test makes its own, the way each page load does.
const server = vi.hoisted(() => ({
  client: undefined as unknown,
  calls: [] as string[],
  respond: (async () => new Response(null, { status: 204 })) as (url: string) => Promise<Response>,
}));

vi.mock("@/integrations/supabase/client", () => ({
  get supabase() {
    return server.client;
  },
}));

import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import ProtectedRoute from "@/components/ProtectedRoute";

let testNumber = 0;
let storageKey = "";

const nowSeconds = () => Math.floor(Date.now() / 1000);
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fakeToken = (expiresAt: number) =>
  ["e30", btoa(JSON.stringify({ sub: "u1", exp: expiresAt })).replace(/=+$/, ""), "sig"].join(".");
const person = {
  id: "u1",
  email: "test.person@example.com",
  aud: "authenticated",
  app_metadata: {},
  user_metadata: {},
  created_at: "2026-01-01T00:00:00Z",
};

// A sign-in saved on this device. A negative number means its one-hour pass
// has already run out, which is normal when the app is opened after a while.
const saveSignIn = (expiresInSeconds: number) => {
  const expiresAt = nowSeconds() + expiresInSeconds;
  localStorage.setItem(
    storageKey,
    JSON.stringify({
      access_token: fakeToken(expiresAt),
      refresh_token: "saved-refresh-token",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: expiresAt,
      user: person,
    })
  );
};

const dataAnswers = (url: string) => {
  if (url.includes("/rest/v1/profiles")) return json(200, { id: "u1", full_name: "Test Person" });
  if (url.includes("/rest/v1/user_roles")) return json(200, []);
  return new Response(null, { status: 204 });
};
const renewWorks = async (url: string) => {
  if (url.includes("grant_type=refresh_token")) {
    const expiresAt = nowSeconds() + 3600;
    return json(200, {
      access_token: fakeToken(expiresAt),
      refresh_token: "new-refresh-token",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: expiresAt,
      user: person,
    });
  }
  return dataAnswers(url);
};
const serverUnreachable = async (url: string) => {
  if (url.includes("/auth/v1/")) throw new TypeError("fetch failed");
  return dataAnswers(url);
};
const renewRefused = async (url: string) => {
  if (url.includes("grant_type=refresh_token")) {
    return json(400, {
      code: 400,
      error_code: "refresh_token_not_found",
      msg: "Invalid Refresh Token: Refresh Token Not Found",
    });
  }
  return dataAnswers(url);
};

function SignOutButton() {
  const { signOut } = useAuth();
  return <button onClick={() => signOut()}>Sign Out</button>;
}

// Opens the app on the home page with a fresh sign-in client, like a page load.
function openApp() {
  const client = createClient("http://sign-in.test", "test-key", {
    auth: {
      storage: window.localStorage,
      storageKey,
      persistSession: true,
      autoRefreshToken: true,
    },
    global: {
      fetch: async (url: RequestInfo | URL) => {
        server.calls.push(String(url));
        return server.respond(String(url));
      },
    },
  });
  server.client = client;

  render(
    <MemoryRouter initialEntries={["/"]}>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<div>LOGIN PAGE</div>} />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <div>THE APP</div>
                <SignOutButton />
              </ProtectedRoute>
            }
          />
        </Routes>
      </AuthProvider>
    </MemoryRouter>
  );
  return client;
}

const wait = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

let client: ReturnType<typeof openApp> | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  localStorage.clear();
  // Each test gets its own storage slot, so one test's client can't reach another's.
  storageKey = `sb-test-${++testNumber}-auth-token`;
  server.calls = [];
  server.respond = renewWorks;
});

afterEach(async () => {
  cleanup();
  await client?.auth.stopAutoRefresh();
  client = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("staying signed in", () => {
  it("keeps waiting instead of showing the login page when the server can't be reached, then opens the app", async () => {
    saveSignIn(-600);
    server.respond = serverUnreachable;

    client = openApp();
    await wait(3 * 60 * 1000);

    expect(screen.queryByText("LOGIN PAGE")).not.toBeInTheDocument();
    expect(screen.queryByText("THE APP")).not.toBeInTheDocument();
    expect(document.querySelector(".animate-spin")).not.toBeNull();
    expect(localStorage.getItem(storageKey)).toContain("saved-refresh-token");

    server.respond = renewWorks;
    await wait(2 * 60 * 1000);

    expect(screen.getByText("THE APP")).toBeInTheDocument();
    expect(screen.queryByText("LOGIN PAGE")).not.toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toContain("new-refresh-token");
  });

  it("opens the app straight away when the saved sign-in is still good", async () => {
    saveSignIn(3000);

    client = openApp();
    await wait(1000);

    expect(screen.getByText("THE APP")).toBeInTheDocument();
  });

  it("shows the login page when nobody is signed in", async () => {
    client = openApp();
    await wait(1000);

    expect(screen.getByText("LOGIN PAGE")).toBeInTheDocument();
  });

  it("shows the login page when the server says the sign-in has ended", async () => {
    saveSignIn(-600);
    server.respond = renewRefused;

    client = openApp();
    await wait(1000);

    expect(screen.getByText("LOGIN PAGE")).toBeInTheDocument();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it("Sign Out signs out this device only, not the person's other devices", async () => {
    saveSignIn(3000);

    client = openApp();
    await wait(1000);
    await act(async () => {
      screen.getByText("Sign Out").click();
    });
    await wait(1000);

    const signOutCalls = server.calls.filter((url) => url.includes("/auth/v1/logout"));
    expect(signOutCalls).toHaveLength(1);
    expect(signOutCalls[0]).toContain("scope=local");
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(screen.getByText("LOGIN PAGE")).toBeInTheDocument();
  });
});
