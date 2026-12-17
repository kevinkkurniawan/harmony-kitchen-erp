'use client';

import React, { useLayoutEffect, useRef } from 'react';
import { LegacyInput } from '@/components/legacy';

/** "1250000" -> "1.250.000" (id-ID thousand dots); 0 shows empty so the grey placeholder 0 appears */
export function formatThousands(value: number | null | undefined): string {
  if (!value) return '';
  return Math.trunc(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

type MoneyInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> & {
  value: number | null | undefined;
  onValueChange: (value: number) => void;
  /** Given: drawn as a LegacyInput in that theme; left out: a plain input styled by className */
  isDark?: boolean;
};

/**
 * Whole-rupiah price field that puts a dot after every 3 digits while typing (Loki, 16 Dec:
 * "titik setelah 3 digit pas ngetik harga"). Only digits are kept; the caret stays after the same digit
 * when a dot is added or removed in front of it.
 */
export default function MoneyInput({ value, onValueChange, isDark, placeholder = '0', ...rest }: MoneyInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  const caretDigits = useRef<number | null>(null);
  const shown = formatThousands(value);

  useLayoutEffect(() => {
    const el = ref.current;
    const digits = caretDigits.current;
    if (!el || digits === null || document.activeElement !== el) return;
    caretDigits.current = null;
    let pos = 0;
    for (let seen = 0; pos < shown.length && seen < digits; pos++) if (/\d/.test(shown[pos])) seen++;
    el.setSelectionRange(pos, pos);
  }, [shown]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    const caret = e.target.selectionStart ?? raw.length;
    // Leading zeros are dropped by the number, so count only the digits that survive
    const digitsBefore = raw.slice(0, caret).replace(/\D/g, '').replace(/^0+/, '').length;
    const digits = raw.replace(/\D/g, '').slice(0, 15);
    caretDigits.current = digitsBefore;
    onValueChange(digits ? Number(digits) : 0);
  };

  const props = {
    ...rest,
    ref,
    type: 'text',
    inputMode: 'numeric' as const,
    autoComplete: 'off',
    placeholder,
    value: shown,
    onChange: handleChange,
  };
  return isDark === undefined ? <input {...props} /> : <LegacyInput isDark={isDark} {...props} />;
}
