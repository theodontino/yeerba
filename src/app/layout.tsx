import type { Metadata } from "next";
import Script from "next/script";
import "./globals.css";
import AppShell from "@/components/AppShell";
import { PaletteProvider } from "@/features/appearance";

const paletteBootstrap = `(()=>{try{const k="student-track:palette",o="chem-track:palette",a=["classic","midnight","nebula","balanced-nebula"],v=localStorage.getItem(k)??localStorage.getItem(o),p=a.includes(v)?v:"balanced-nebula";localStorage.setItem(k,p);document.documentElement.dataset.palette=p;document.documentElement.style.colorScheme=p==="classic"?"light":"dark"}catch{document.documentElement.dataset.palette="balanced-nebula";document.documentElement.style.colorScheme="dark"}})()`;

export const metadata: Metadata = {
  title: "叶儿粑 · 本地教学助理",
  description: "教师与助教一起备课、组卷、跟进学生学习的本地工作区。",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN" className="h-full antialiased" suppressHydrationWarning>
      <body>
        <Script id="palette-bootstrap" strategy="beforeInteractive" dangerouslySetInnerHTML={{ __html: paletteBootstrap }} />
        <PaletteProvider><AppShell>{children}</AppShell></PaletteProvider>
      </body>
    </html>
  );
}
