import { connection } from "next/server";
import { requireSignIn } from "@/server/page-auth";
import { AccountView } from "./AccountView";

export const metadata = { title: "Account · Radio Control" };

export default async function AccountPage() {
  await connection();
  const { user } = await requireSignIn();
  return <AccountView user={user} />;
}
