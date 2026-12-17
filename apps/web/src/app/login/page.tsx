import { connection } from "next/server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE } from "@/server/auth";
import { runtime } from "@/server/runtime";
import { LoginForm } from "./LoginForm";

export const metadata = { title: "Sign in · Radio Control" };

export default async function LoginPage() {
  await connection();
  const { auth } = await runtime();
  if (await auth.resolve((await cookies()).get(SESSION_COOKIE)?.value)) redirect("/");
  return <LoginForm setup={await auth.needsSetup()} />;
}
