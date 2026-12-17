import { connection } from "next/server";
import { redirect } from "next/navigation";
import { requireSignIn } from "@/server/page-auth";
import { runtime } from "@/server/runtime";
import { UsersView } from "./UsersView";

export const metadata = { title: "Users · Radio Control" };

export default async function UsersPage() {
  await connection();
  const p = await requireSignIn();
  if (p.user.role !== "admin") redirect("/");
  const { accounts } = await runtime();
  return <UsersView me={p.user} initialUsers={await accounts.list(p)} initialLog={await accounts.recent(p)} />;
}
