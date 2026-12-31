import { useTranslation } from "../../../i18n";
import { transcriptionProviders, type TranscriptionProvider } from "../../../../shared/transcription";
import { Icon } from "../../../ui/Icon";
import { Accordion } from "../../../ui/primitives";

type Support = "yes" | "partly" | "no";

/** What each service does through SubSmelt today, not everything its server could do. */
const features: Record<string, Record<TranscriptionProvider, Support>> = {
  chooseModel: { whisper: "yes", scribecrate: "no", lemonade: "yes" },
  downloadModels: { whisper: "yes", scribecrate: "no", lemonade: "yes" },
  progress: { whisper: "yes", scribecrate: "no", lemonade: "yes" },
  silence: { whisper: "yes", scribecrate: "partly", lemonade: "partly" },
  traditionalChinese: { whisper: "yes", scribecrate: "no", lemonade: "partly" },
  recognition: { whisper: "no", scribecrate: "yes", lemonade: "no" },
  device: { whisper: "yes", scribecrate: "no", lemonade: "no" },
  logs: { whisper: "yes", scribecrate: "no", lemonade: "no" },
  speakers: { whisper: "no", scribecrate: "partly", lemonade: "no" },
};

interface Props {
  names: Record<TranscriptionProvider, string>;
  active: TranscriptionProvider;
}

export function ServiceComparison({ names, active }: Props) {
  const { t } = useTranslation();
  const title = t("settings.transcription.compare.title");
  return (
    <Accordion title={title}>
      <div className="space-y-3 text-xs">
        <div className="overflow-x-auto">
          <table className="w-full max-w-2xl border-collapse">
            <caption className="sr-only">{title}</caption>
            <thead>
              <tr>
                <td />
                {transcriptionProviders.map((provider) => (
                  <th
                    key={provider}
                    scope="col"
                    className={`px-1 py-2 text-center sm:px-3 ${provider === active ? "font-semibold text-text" : "font-medium text-muted"}`}
                  >
                    {names[provider]}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(features).map(([feature, support]) => (
                <tr key={feature} className="border-t border-border">
                  <th scope="row" className="py-2 pr-2 text-left font-normal text-text">
                    {t(`settings.transcription.compare.${feature}`)}
                  </th>
                  {transcriptionProviders.map((provider) => (
                    <td key={provider} className="px-1 py-2 text-center sm:px-3">
                      <SupportMark support={support[provider]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ul className="max-w-2xl space-y-2 leading-relaxed text-muted">
          {(["scribecrate", "lemonade"] as const).map((provider) => (
            <li key={provider}>
              <strong className="text-text">{names[provider]}</strong>{" "}
              {t(`settings.transcription.compare.${provider}Note`)}
            </li>
          ))}
        </ul>
      </div>
    </Accordion>
  );
}

function SupportMark({ support }: { support: Support }) {
  const { t } = useTranslation();
  const label = t(`settings.transcription.compare.${support}`);
  if (support === "partly") return <span className="text-warning">{label}</span>;
  return (
    <span className={support === "yes" ? "text-success" : "text-muted"}>
      <Icon name={support === "yes" ? "done" : "close"} />
      <span className="sr-only">{label}</span>
    </span>
  );
}
