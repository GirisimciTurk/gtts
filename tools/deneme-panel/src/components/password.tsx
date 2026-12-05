import { Dices } from "lucide-react";
import { randomPassword } from "../api";
import { Button, Input } from "./ui";

/**
 * Yöneticinin verdiği geçici şifre: görünür yazılır (kişiye iletilecek), "Üret" rastgele bir şifre koyar.
 * Kişi ilk girişte Hesabım'dan kendi şifresini belirler.
 */
export function TemporaryPassword({ value, onChange, required }: { value: string; onChange: (v: string) => void; required?: boolean }) {
  return (
    <div className="flex gap-2">
      <Input
        required={required}
        minLength={8}
        maxLength={128}
        autoComplete="off"
        spellCheck={false}
        className="font-mono"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <Button onClick={() => onChange(randomPassword())}>
        <Dices size={15} /> Üret
      </Button>
    </div>
  );
}
