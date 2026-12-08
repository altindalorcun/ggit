import { useTranslation } from "react-i18next";
import { RiskyActionDialog } from "../../design/primitives";
import { confirmKeptRestart, useKeptPracticeConfirm } from "./launch";

/** Asks before "Start Tutorial Again" deletes a Practice Repository the user chose to keep. */
export function KeptPracticeDialog() {
  const { t } = useTranslation();
  const open = useKeptPracticeConfirm((s) => s.open);
  return (
    <RiskyActionDialog
      open={open}
      title={t("tutorial.confirm.keptRestart.title")}
      consequence={t("tutorial.confirm.keptRestart.consequence")}
      confirmLabel={t("tutorial.confirm.keptRestart.confirm")}
      cancelLabel={t("common.cancel")}
      onCancel={() => useKeptPracticeConfirm.setState({ open: false })}
      onConfirm={() => void confirmKeptRestart()}
    />
  );
}
