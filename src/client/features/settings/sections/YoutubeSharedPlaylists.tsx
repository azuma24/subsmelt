import { useTranslation } from "../../../i18n";
import { FORM_LABEL_CLS } from "../../../ui/form-classes";
import { LoadRegion } from "../../../ui/QueryState";
import { useKnowledgeBaseShare } from "../../youtube/knowledge-base";
import { KnowledgeBaseGuideButton, SharedPlaylists } from "../../youtube/KnowledgeBaseGuide";

export function YoutubeSharedPlaylists() {
  const { t } = useTranslation();
  const { state, share, retry } = useKnowledgeBaseShare();
  return (
    <div className="space-y-2 md:max-w-[520px]">
      <span className={FORM_LABEL_CLS}>{t("youtube.knowledgeBase.shared")}</span>
      <p className="text-xs leading-5 text-faint">{t("settings.youtube.sharedHint")}</p>
      <LoadRegion
        state={state}
        label={t("youtube.knowledgeBase.shared")}
        skeleton={<div className="h-12 rounded-sm bg-surface-raised" aria-hidden="true" />}
        loadFailed={(message) => t("youtube.knowledgeBase.guide.loadFailed", { message })}
        refreshFailed={(message) => t("youtube.knowledgeBase.guide.refreshFailed", { message })}
        onRetry={retry}
      >
        {share && <SharedPlaylists share={share} linked />}
      </LoadRegion>
      <KnowledgeBaseGuideButton />
    </div>
  );
}
