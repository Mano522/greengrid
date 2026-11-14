"use client";

import React, { createContext, useContext, useState, useEffect } from "react";
import {
  User,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  signInWithPopup,
  onAuthStateChanged,
  sendPasswordResetEmail,
  updateProfile,
} from "firebase/auth";
import {
  auth,
  googleProvider,
  isFirebaseConfigured,
  syncUserProfileToFirestore,
  fetchUserProfileFromFirestore,
  UserProfileData,
} from "@/lib/firebase";
import { useRole, UserRole } from "@/components/RoleContext";

export interface DemoUser {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string | null;
  isDemo?: boolean;
}

export type AuthUser = (User | DemoUser) & { isDemo?: boolean };

// ---------------------------------------------------------------------------
// LocalStoredAccount — used ONLY when Firebase is NOT configured (offline/dev
// fallback). Passwords are intentionally stored only in that scenario.
// When Firebase IS configured, all auth is handled by Firebase exclusively.
// ---------------------------------------------------------------------------
interface LocalStoredAccount {
  email: string;
  password: string; // plain-text, only used in no-Firebase fallback
  user: {
    uid: string;
    email: string;
    displayName: string;
    photoURL?: string | null;
  };
  profile: UserProfileData;
}

interface AuthContextType {
  user: AuthUser | null;
  userProfile: UserProfileData | null;
  loading: boolean;
  isDemoMode: boolean;
  isFirebaseConfigured: boolean;
  loginWithEmail: (email: string, password: string) => Promise<User | AuthUser | void>;
  registerWithEmail: (
    email: string,
    password: string,
    displayName: string,
    role: UserRole,
    organization?: string
  ) => Promise<User | AuthUser | void>;
  loginWithGoogle: () => Promise<void>;
  loginAsDemo: (role: UserRole, customName?: string) => Promise<void>;
  logout: () => Promise<void>;
  resetPassword: (email: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Local-fallback storage keys (only used when Firebase is NOT configured)
const LOCAL_ACCOUNTS_KEY = "igg_registered_accounts";
const LOCAL_SESSION_KEY = "igg_current_user";

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfileData | null>(null);
  const [loading, setLoading] = useState(true);
  const { setRole } = useRole();

  useEffect(() => {
    // Remove any stale demo session
    localStorage.removeItem("igg_demo_user");

    if (auth && isFirebaseConfigured) {
      // -----------------------------------------------------------------------
      // FIREBASE PATH: Firebase is the single source of truth.
      // onAuthStateChanged fires on every page load / tab, so we never need to
      // read localStorage for user identity — Firebase handles persistence.
      // -----------------------------------------------------------------------
      const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
        if (firebaseUser) {
          setUser(firebaseUser);
          const profile = await fetchUserProfileFromFirestore(firebaseUser.uid);
          if (profile) {
            setUserProfile(profile);
            if (profile.role) setRole(profile.role);
          } else {
            // First-time login via Google / no Firestore doc yet
            const newProfile = await syncUserProfileToFirestore(firebaseUser, { role: "citizen" });
            if (newProfile) setUserProfile(newProfile);
          }
        } else {
          setUser(null);
          setUserProfile(null);
        }
        setLoading(false);
      });
      return () => unsubscribe();
    }

    // -----------------------------------------------------------------------
    // LOCAL FALLBACK PATH: Firebase is NOT configured.
    // Restore session from localStorage so the user stays logged in after
    // a page refresh.
    // -----------------------------------------------------------------------
    const savedUserJson = localStorage.getItem(LOCAL_SESSION_KEY);
    if (savedUserJson) {
      try {
        const savedAccount: LocalStoredAccount = JSON.parse(savedUserJson);
        if (savedAccount?.user) {
          setUser(savedAccount.user as AuthUser);
          setUserProfile(savedAccount.profile);
          if (savedAccount.profile?.role) setRole(savedAccount.profile.role);
        }
      } catch {
        localStorage.removeItem(LOCAL_SESSION_KEY);
      }
    }
    setLoading(false);
  }, [setRole]);

  // ---------------------------------------------------------------------------
  // LOGIN
  // ---------------------------------------------------------------------------
  const loginWithEmail = async (email: string, password: string) => {
    const cleanEmail = email.trim().toLowerCase();

    if (auth && isFirebaseConfigured) {
      // Firebase is configured — use it exclusively. Any error from Firebase
      // is surfaced directly to the user; we do NOT fall back to localStorage
      // so that cross-device login always works.
      try {
        const userCredential = await signInWithEmailAndPassword(auth, cleanEmail, password);
        const fbUser = userCredential.user;
        const profile = await fetchUserProfileFromFirestore(fbUser.uid);
        if (profile) {
          setUserProfile(profile);
          if (profile.role) setRole(profile.role);
        }
        setUser(fbUser);
        return fbUser;
      } catch (fbError: any) {
        // Map Firebase error codes to friendly messages and re-throw so the
        // login form can display the actual reason.
        const code = fbError?.code ?? "";
        if (
          code === "auth/user-not-found" ||
          code === "auth/wrong-password" ||
          code === "auth/invalid-credential" ||
          code === "auth/invalid-email"
        ) {
          throw new Error("Invalid email or password. Please check your credentials and try again.");
        }
        if (code === "auth/too-many-requests") {
          throw new Error("Too many failed attempts. Please wait a moment and try again.");
        }
        if (code === "auth/network-request-failed") {
          throw new Error("Network error. Please check your internet connection and try again.");
        }
        // Re-throw the original for any other Firebase error
        throw fbError;
      }
    }

    // -------------------------------------------------------------------------
    // Local fallback (Firebase NOT configured)
    // -------------------------------------------------------------------------
    const registeredJson = localStorage.getItem(LOCAL_ACCOUNTS_KEY);
    const registeredAccounts: LocalStoredAccount[] = registeredJson
      ? JSON.parse(registeredJson)
      : [];
    const account = registeredAccounts.find((a) => a.email.toLowerCase() === cleanEmail);

    if (!account) {
      throw new Error(
        "No account found with this email. Please check your email or create an account."
      );
    }
    if (account.password !== password) {
      throw new Error("Invalid password. Please check your credentials.");
    }

    setUser(account.user as AuthUser);
    setUserProfile(account.profile);
    if (account.profile?.role) setRole(account.profile.role);
    localStorage.setItem(LOCAL_SESSION_KEY, JSON.stringify(account));
    return account.user;
  };

  // ---------------------------------------------------------------------------
  // REGISTER
  // ---------------------------------------------------------------------------
  const registerWithEmail = async (
    email: string,
    password: string,
    displayName: string,
    role: UserRole,
    organization?: string
  ) => {
    const cleanEmail = email.trim().toLowerCase();
    const cleanName = displayName.trim() || cleanEmail.split("@")[0];

    if (auth && isFirebaseConfigured) {
      // Firebase is configured — register exclusively in Firebase.
      // We do NOT also store the account in localStorage, because that would
      // make login work only on the registering device.
      const userCredential = await createUserWithEmailAndPassword(
        auth,
        cleanEmail,
        password
      );
      const fbUser = userCredential.user;
      await updateProfile(fbUser, { displayName: cleanName });
      const profile = await syncUserProfileToFirestore(
        { ...fbUser, displayName: cleanName },
        { role, organization }
      );
      if (profile) {
        setUserProfile(profile);
        setRole(role);
      }
      setUser(fbUser);
      return fbUser;
    }

    // -------------------------------------------------------------------------
    // Local fallback (Firebase NOT configured)
    // -------------------------------------------------------------------------
    const registeredJson = localStorage.getItem(LOCAL_ACCOUNTS_KEY);
    const registeredAccounts: LocalStoredAccount[] = registeredJson
      ? JSON.parse(registeredJson)
      : [];

    const existing = registeredAccounts.find((a) => a.email.toLowerCase() === cleanEmail);
    if (existing) {
      throw new Error("An account with this email already exists. Please sign in.");
    }

    const uid = `user_${Date.now()}`;
    const org =
      organization ||
      (role === "discom"
        ? "DISCOM Utility"
        : role === "policymaker"
        ? "Energy Authority"
        : "Residential Consumer");

    const newAccount: LocalStoredAccount = {
      email: cleanEmail,
      password,
      user: { uid, email: cleanEmail, displayName: cleanName, photoURL: null },
      profile: {
        uid,
        email: cleanEmail,
        displayName: cleanName,
        role,
        organization: org,
        createdAt: new Date().toISOString(),
        lastLogin: new Date().toISOString(),
      },
    };

    registeredAccounts.push(newAccount);
    localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(registeredAccounts));
    localStorage.setItem(LOCAL_SESSION_KEY, JSON.stringify(newAccount));

    setUser(newAccount.user as AuthUser);
    setUserProfile(newAccount.profile);
    setRole(role);
    return newAccount.user;
  };

  // ---------------------------------------------------------------------------
  // GOOGLE LOGIN
  // ---------------------------------------------------------------------------
  const loginWithGoogle = async () => {
    if (!auth || !googleProvider || !isFirebaseConfigured) {
      throw new Error("Google sign-in is not configured. Please use email and password.");
    }
    const cred = await signInWithPopup(auth, googleProvider);
    const profile = await syncUserProfileToFirestore(cred.user, { role: "citizen" });
    if (profile) {
      setUserProfile(profile);
      if (profile.role) setRole(profile.role);
    }
    setUser(cred.user);
  };

  // Direct demo login is strictly disabled
  const loginAsDemo = async (_role: UserRole, _customName?: string) => {
    throw new Error("Direct demo login has been disabled. Mandatory authentication is required.");
  };

  // ---------------------------------------------------------------------------
  // LOGOUT
  // ---------------------------------------------------------------------------
  const logout = async () => {
    localStorage.removeItem("igg_demo_user");
    localStorage.removeItem(LOCAL_SESSION_KEY);
    if (auth) {
      try {
        await signOut(auth);
      } catch (e) {
        console.warn("Sign out warning:", e);
      }
    }
    setUser(null);
    setUserProfile(null);
  };

  // ---------------------------------------------------------------------------
  // RESET PASSWORD
  // ---------------------------------------------------------------------------
  const resetPassword = async (email: string) => {
    const cleanEmail = email.trim().toLowerCase();
    if (auth && isFirebaseConfigured) {
      await sendPasswordResetEmail(auth, cleanEmail);
      return;
    }
    // Local fallback: just check if the account exists
    const registeredJson = localStorage.getItem(LOCAL_ACCOUNTS_KEY);
    const registeredAccounts: LocalStoredAccount[] = registeredJson
      ? JSON.parse(registeredJson)
      : [];
    const account = registeredAccounts.find((a) => a.email.toLowerCase() === cleanEmail);
    if (!account) {
      throw new Error("No account found with this email address.");
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        userProfile,
        loading,
        isDemoMode: false,
        isFirebaseConfigured,
        loginWithEmail,
        registerWithEmail,
        loginWithGoogle,
        loginAsDemo,
        logout,
        resetPassword,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
