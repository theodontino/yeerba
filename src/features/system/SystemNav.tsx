"use client";

import { Bot, FlaskConical, Palette, Cpu, Cable, HardDrive, Info, Scale, Activity, Download } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

const icons=[Activity,FlaskConical,Palette,Cpu,Bot,Cable,HardDrive,Download,Info,Scale];
const items: Array<{ href: string; label: string }> = [
  { href: "/approvals?view=operations", label:"运行与授权" },
  { href: "/system/rules", label: "规则实验室" },
  { href: "/system/appearance", label: "外观" },
  { href: "/system/configuration", label: "LLM 配置" },
  { href: "/system/assistants", label: "外部助教" },
  { href: "/system/integrations", label: "集成与工具" },
  { href: "/system/maintenance", label: "维护与日志" },
  { href:"/export",label:"导出数据" },
  { href: "/system/about", label: "关于" },
  { href: "/system/license", label: "开源许可" },
];

export default function SystemNav() {
  const pathname = usePathname();
  return <nav className="system-nav" aria-label="系统中心">{items.map((item,i) => {const Icon=icons[i];return <Link key={item.href} href={item.href} aria-current={pathname === item.href ? "page" : undefined}><Icon size={15}/>{item.label}</Link>})}</nav>;
}
