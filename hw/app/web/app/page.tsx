import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth';
import { homePath } from '@/lib/access';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const user = await getSessionUser();
  redirect(user ? homePath(user.role) : '/login');
}
