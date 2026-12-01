import { useEffect } from 'react';
import { useRouter } from 'expo-router';

// WHY: the profile screen lives at /(tabs)/explore, so /profile had no
// route and the static web export 404'd it (Vercel serves one HTML file
// per route — /explore and /map return 200, /profile 404). This redirect
// screen gives /profile a real route file, so the export emits
// profile.html, the deep link loads, and in-app router.push('/profile')
// lands on the profile tab too.
export default function ProfileRedirect() {
  const router = useRouter();
  useEffect(() => {
    router.replace('/explore');
  }, [router]);
  return null;
}
