-- Cups between colleagues have no kind any more (15 Dec 2026 decision): the giver only picks 10, 15 or 20 points.
-- Existing cups keep their points and lose their kind. System cups (BILGELIK, MERAK, SINERJI, ACIK_GOREV) stay.
ALTER TABLE recognitions DROP CONSTRAINT recognitions_kupa_check;
UPDATE recognitions SET kupa = 'KUPA' WHERE kupa IN ('SORUN_COZME', 'INOVASYON', 'KRIZ');
ALTER TABLE recognitions ADD CONSTRAINT recognitions_kupa_check
    CHECK (kupa IN ('KUPA', 'BILGELIK', 'MERAK', 'SINERJI', 'ACIK_GOREV'));
