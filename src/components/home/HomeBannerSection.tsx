import { Link } from "react-router-dom";
import type { HomeBannerSlide } from "@/lib/home-layout";
import { useLanguage } from "@/contexts/LanguageContext";

type HomeBannerSectionProps = {
  slides: HomeBannerSlide[];
  sectionId: string;
  /** hero banners are taller than promo / secondary strips */
  tall?: boolean;
};

/** Admin-configured banner slides (hero / promo / secondary) — scroll-snap strip with gradient fallback. */
const HomeBannerSection = ({ slides, sectionId, tall }: HomeBannerSectionProps) => {
  const { lang } = useLanguage();
  const list = slides.filter((s) => s.title || s.image);
  if (!list.length) return null;

  return (
    <section data-home-section={sectionId}>
      <div
        data-no-swipe
        className="flex gap-3 overflow-x-auto snap-x snap-mandatory pb-1"
        style={{ scrollbarWidth: "none" }}
      >
        {list.map((slide) => {
          const title = lang === "ar" ? slide.title : slide.titleEn || slide.title;
          const subtitle = lang === "ar" ? slide.subtitle : slide.subtitleEn || slide.subtitle;
          const cta = lang === "ar" ? slide.ctaLabel : slide.ctaLabelEn || slide.ctaLabel;
          const body = (
            <div
              className={`relative overflow-hidden rounded-2xl text-white ${
                tall ? "h-44 sm:h-56" : "h-32 sm:h-40"
              } w-[88vw] sm:w-[28rem] md:w-[34rem] max-w-full`}
              style={{ background: slide.accent || "linear-gradient(135deg,#14352C,#2d6b58)" }}
            >
              {slide.image ? (
                <img
                  src={slide.image}
                  alt=""
                  loading="lazy"
                  decoding="async"
                  className="absolute inset-0 h-full w-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              ) : null}
              <div className="absolute inset-0 bg-gradient-to-l from-black/55 via-black/20 to-transparent" />
              <div className="relative z-10 flex h-full flex-col justify-center gap-1 p-4 sm:p-6 text-start">
                <h3 className="font-heading font-bold text-lg sm:text-2xl leading-tight">{title}</h3>
                {subtitle ? <p className="text-xs sm:text-sm opacity-90 line-clamp-2">{subtitle}</p> : null}
                {cta ? (
                  <span className="mt-1 inline-flex w-fit rounded-full bg-white/90 px-3 py-1 text-xs font-bold text-primary">
                    {cta}
                  </span>
                ) : null}
              </div>
            </div>
          );
          return slide.ctaUrl ? (
            <Link key={slide.id} to={slide.ctaUrl} className="shrink-0 snap-start">
              {body}
            </Link>
          ) : (
            <div key={slide.id} className="shrink-0 snap-start">
              {body}
            </div>
          );
        })}
      </div>
    </section>
  );
};

export default HomeBannerSection;
