import { useEffect, useRef } from 'react';
import { renderGoogleButton } from '@/auth/google';

const GoogleSignIn = () => {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => renderGoogleButton(container.current!), []);
  return <div ref={container} className="min-h-10" />;
};
export default GoogleSignIn;
