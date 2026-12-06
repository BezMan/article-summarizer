import type { ReactNode } from "react";

export const metadata = { title: "Article Summarizer" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
