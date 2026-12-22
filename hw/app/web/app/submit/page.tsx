import { redirect } from 'next/navigation';
import { getSessionUser } from '@/lib/auth';
import { pageAccess } from '@/lib/access';
import Shell from '@/components/Shell';
import SubmitForm from './SubmitForm';

export const dynamic = 'force-dynamic';

export default async function SubmitPage() {
  const user = await getSessionUser();
  const a = pageAccess(user, '/submit');
  if (!user || a === 'login') redirect('/login');
  if (a !== 'allow') redirect('/login?error=forbidden');
  return (
    <Shell user={user} current="/submit" title="ส่งงาน">
      <p className="sg-meta">หน่วยงาน {user.unit}</p>
      <SubmitForm />
    </Shell>
  );
}
