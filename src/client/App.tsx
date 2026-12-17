import { lazy, Suspense, useEffect, useRef } from "react";
import { Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "./i18n";
import { ToastProvider, useToast } from "./ui/Toast";
import { ConfirmProvider } from "./ui/ConfirmModal";
import { formatDur } from "./lib";
import { applyTheme, getThemePref, watchSystemTheme } from "./lib/theme";
import { applyFontScale, getFontScale } from "./lib/font-scale";
import { IsMobileContext, useJobsQuery, useQueueStatusQuery, useSSE, useViewportIsMobile } from "./hooks";
import type { Job } from "./types";
import type { DependencyWaitStatus } from "../shared/dependency-wait";
import { DesktopSidebar, MobileBottomNav } from "./app/shell";
import { LANGUAGES } from "./app/constants";
import { LibraryPage } from "./features/library/LibraryPage";
import { dashboardHref } from "./features/library/dashboard-params";
import { scanPartialMessage } from "./features/library/ScanWarning";
import { againToast } from "./features/library/transcribe-again";
import { LEGACY_REDIRECTS, LegacyRedirect } from "./app/redirects";
import { SettingsLayout } from "./features/settings/SettingsLayout";

const NO_WAITS: DependencyWaitStatus[] = [];
const UsagePage = lazy(() => import("./features/usage/UsagePage").then((m) => ({ default: m.UsagePage })));
const LogsPage = lazy(() => import("./features/logs/LogsPage").then((m) => ({ default: m.LogsPage })));
const JobDetailPage = lazy(() =>
  import("./features/jobs/JobDetailPage").then((m) => ({
    default: m.JobDetailPage,
  })),
);
const TranslationLanguagesPage = lazy(() =>
  import("./features/tasks/TasksPage").then((m) => ({
    default: m.TranslationLanguagesPage,
  })),
);
const SettingsPage = lazy(() =>
  import("./features/settings/SettingsPage").then((m) => ({
    default: m.SettingsPage,
  })),
);
const ConvertPage = lazy(() =>
  import("./features/convert/ConvertPage").then((m) => ({
    default: m.ConvertPage,
  })),
);
const YoutubePage = lazy(() =>
  import("./features/youtube/YoutubePage").then((m) => ({
    default: m.YoutubePage,
  })),
);
const WhisperPage = lazy(() =>
  import("./features/whisper/WhisperPage").then((m) => ({
    default: m.WhisperPage,
  })),
);

export default function App() {
  return (
    <ToastProvider>
      <ConfirmProvider>
        <AppInner />
      </ConfirmProvider>
    </ToastProvider>
  );
}

function AppInner() {
  const { addToast } = useToast();
  const { t, i18n } = useTranslation();
  const isMobile = useViewportIsMobile();
  const jobsQuery = useJobsQuery();
  const queueQuery = useQueueStatusQuery();
  const location = useLocation();
  const navigate = useNavigate();
  // Failures since the user last dismissed the failure toast. They collapse
  // into one toast that counts up, instead of one persistent toast per job.
  const failedJobsRef = useRef(0);

  useSSE((type, data) => {
    if (type === "scan:complete" && data.complete === false) {
      addToast(scanPartialMessage(t, data.errors), "error", { persistent: true, key: "scan:partial" });
    }
    if (type === "job:done") {
      addToast(
        t("dashboard.toast.jobComplete", {
          name: String(data.srtName ?? ""),
          lang: String(data.langCode ?? ""),
          dur: formatDur(Number(data.durationSeconds ?? 0)),
        }),
        "success",
      );
    }
    if (type === "job:review") {
      const file = String(data.file ?? "");
      if (data.result === "reviewed") addToast(t("review.now.finished", { file }), "success");
      if (data.result === "skipped") addToast(`${file}: ${t(`review.skipped.${String(data.reason)}`)}`, "info");
      if (data.result === "failed") addToast(t("review.now.ended", { file }), "error");
    }
    if (type === "job:error") {
      failedJobsRef.current += 1;
      const count = failedJobsRef.current;
      addToast(
        count === 1
          ? t("dashboard.toast.jobFailed", { name: String(data.srtName ?? ""), error: String(data.error ?? "") })
          : t("dashboard.toast.jobsFailed", { count }),
        "error",
        {
          persistent: true,
          key: "job:error",
          action: {
            label: t("dashboard.toast.viewFailed"),
            onClick: () => navigate(dashboardHref({ status: "error" })),
          },
          onDismiss: () => {
            failedJobsRef.current = 0;
          },
        },
      );
    }
    const again = againToast(type, data, t);
    if (again) addToast(again.message, again.tone);
    if (type === "queue:finished") addToast(t("dashboard.toast.queueFinished"), "success");
    if (type === "queue:stopped") addToast(t("dashboard.toast.queueStopped"), "info");
    if (type === "queue:failed")
      addToast(t("dashboard.toast.queueFailed", { defaultValue: "Queue failed. Check the logs and retry." }), "error", {
        persistent: true,
        key: "queue:failed",
      });
  });

  const queueRunning = Boolean(queueQuery.data?.running ?? jobsQuery.data?.queueRunning ?? false);
  const errorCount = jobsQuery.data?.jobs?.filter((j: Job) => j.status === "error").length || 0;

  useEffect(() => {
    const current = LANGUAGES.find((lang) => i18n.language === lang.code || i18n.language.startsWith(`${lang.code}-`));
    document.documentElement.dir = current?.dir || "ltr";
    document.documentElement.lang = current?.code || "en";
  }, [i18n.language]);

  // Apply the stored theme and follow OS scheme changes while on "system".
  useEffect(() => {
    applyTheme(getThemePref());
    applyFontScale(getFontScale());
    return watchSystemTheme(() => {
      if (getThemePref() === "system") applyTheme("system");
    });
  }, []);

  return (
    <IsMobileContext.Provider value={isMobile}>
      <div className="flex h-dvh min-h-dvh bg-canvas text-text">
        {!isMobile && (
          <DesktopSidebar
            queueRunning={queueRunning}
            dependencyWaits={queueQuery.data?.dependencyWaits ?? NO_WAITS}
            errorCount={errorCount}
            currentPath={location.pathname}
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* relative: absolutely placed descendants (the sr-only labels in every row) must be
              clipped by this scroller; otherwise they stretch the document and iOS lets the
              whole page pan and bounce behind it. */}
          <main className={`relative flex-1 overflow-auto ${isMobile ? "pb-tabbar" : ""}`}>
            <Suspense fallback={<div className="p-8 text-faint">{t("common.loading")}</div>}>
              <Routes>
                <Route path="/" element={<LibraryPage />} />
                <Route path="/whisper" element={<WhisperPage />} />
                <Route path="/youtube" element={<YoutubePage />} />
                <Route path="/convert" element={<ConvertPage />} />
                <Route path="/settings" element={<SettingsLayout />}>
                  <Route index element={<SettingsPage />} />
                  <Route path="languages" element={<TranslationLanguagesPage />} />
                  <Route path="usage" element={<UsagePage />} />
                  <Route path="logs" element={<LogsPage />} />
                </Route>
                {Object.keys(LEGACY_REDIRECTS).map((from) => (
                  <Route key={from} path={from} element={<LegacyRedirect />} />
                ))}
                <Route path="/jobs/:id" element={<JobDetailPage />} />
              </Routes>
            </Suspense>
          </main>
          {isMobile && <MobileBottomNav currentPath={location.pathname} />}
        </div>
      </div>
    </IsMobileContext.Provider>
  );
}
