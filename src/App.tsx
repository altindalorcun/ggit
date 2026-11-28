import { useTranslation } from "react-i18next";

function App() {
  const { t } = useTranslation();
  return <main>{t("app.name")}</main>;
}

export default App;
