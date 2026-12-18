import { redirect } from "next/navigation";
import { AppShell } from "@/components/AppShell";
import { isDemoSession } from "@/lib/auth-edge";
import { getServerSession } from "@/lib/auth-node";

export default async function AuthenticatedLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await getServerSession();
  if (!session) {
    redirect("/login");
  }

  return (
    <AppShell
      username={session.username}
      isDemo={isDemoSession(session)}
    >
      {children}
    </AppShell>
  );
}
