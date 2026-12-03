"use client";

import { PageHeader } from "@/components/page-header";

export default function VideoInstructionsPage() {
  return (
    <>
      <PageHeader
        title="Видеоинструкции"
        description="Роликов пока нет. Текстовые шаги по разделам кабинета собраны в инструкции."
      />
      <section className="rounded-xl border border-[var(--tk-line)] bg-white p-5 text-sm leading-relaxed">
        <p>Скоро. Когда ролики появятся, они будут здесь. Пока пользуйтесь страницей «Инструкция».</p>
      </section>
    </>
  );
}
