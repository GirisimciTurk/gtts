-- Kişisel cihazda "Güne başla" ve "Günü kapat" · şartname v2 → Masaüstü ajanı → Kişisel cihaz modu:
-- ajan mesai penceresinde "ya da çalışan tepsiden 'Güne başla' dediğinde olay toplar. Mesai dışında
-- ve 'Günü kapat'tan sonra hiçbir olay toplanmaz."
CREATE TABLE collection_overrides (
    id          bigserial PRIMARY KEY,
    employee_id uuid NOT NULL REFERENCES employees(id),
    is_gunu     date NOT NULL,
    tur         text NOT NULL CHECK (tur IN ('BASLAT','KAPAT')),
    zaman       timestamptz NOT NULL DEFAULT now(),
    device_id   uuid
);
CREATE INDEX collection_overrides_gun ON collection_overrides (employee_id, is_gunu);

GRANT SELECT, INSERT ON collection_overrides TO gtts_app;
GRANT USAGE, SELECT ON SEQUENCE collection_overrides_id_seq TO gtts_app;
