import { redirect } from "next/navigation";
import { getServerSession } from "@/lib/auth-node";

export default async function HomePage() {
  const session = await getServerSession();
  if (!session) {
    redirect("/login");
  }
  redirect("/review");
}
