import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from 'react';
import {
  getAuthState,
  subscribeAuth,
  initializeAuth,
  connect,
  disable,
  disconnect,
  type AuthState
} from '@/auth';
type AuthContextValue = AuthState & {
  connect: typeof connect;
  disable: typeof disable;
  disconnect: typeof disconnect;
};
const AuthContext = createContext<AuthContextValue | undefined>(undefined);
export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const state = useSyncExternalStore(subscribeAuth, getAuthState);
  useEffect(() => {
    void initializeAuth().catch(() => {});
  }, []);
  return (
    <AuthContext.Provider value={{ ...state, connect, disable, disconnect }}>
      {children}
    </AuthContext.Provider>
  );
};
export const useAuthContext = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuthContext must be used within an AuthProvider');
  return context;
};
