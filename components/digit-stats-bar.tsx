'use client';

import { Localize } from '@deriv-com/translations';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { formatPercent } from '@/lib/locale-format';
import { useAppTranslations } from '@/components/custom/i18n-provider';
import type { DigitStats } from '../lib/types';
import type { HotDigitSnapshot } from '@/lib/hot-digit-tracker';
import type { OverZeroSnapshot } from '@/lib/over-zero-tracker';

interface DigitStatsBarProps {
  digitStats: DigitStats;
  selectedDigit: number;
  onDigitSelect: (digit: number) => void;
  hotDigitSnapshot?: HotDigitSnapshot;
  overZeroSnapshot?: OverZeroSnapshot;
}

export function DigitStatsBar({
  digitStats,
  selectedDigit,
  onDigitSelect,
  hotDigitSnapshot,
  overZeroSnapshot,
}: DigitStatsBarProps) {
  const { locale } = useAppTranslations();
  const displayPercentages = overZeroSnapshot?.percentages ?? digitStats.percentages;
  const maxPct = Math.max(...displayPercentages);
  const minPct = Math.min(...displayPercentages);
  const hotDigits = new Set(hotDigitSnapshot?.hotDigits ?? []);

  return (
    <div className="h-full flex flex-col min-h-0">
      <span className="text-xs sm:text-sm text-muted-foreground mb-2 sm:mb-3">
        <Localize i18n_default_text="Last digit prediction" />
      </span>
      {hotDigitSnapshot && (
        <div className="mb-2 w-fit rounded-full border border-primary/30 bg-primary/10 px-2.5 py-1 font-mono text-[10px] font-semibold text-primary sm:text-xs">
          HOT 7: [{hotDigitSnapshot.hotDigits.join(', ')}] • SHARE{' '}
          {formatPercent(hotDigitSnapshot.topSevenShare, 1, locale)}
        </div>
      )}
      <div className="flex-1 flex items-center min-h-0">
        <div className="grid grid-cols-5 gap-1.5 sm:gap-3 place-items-center w-full">
        {digitStats.percentages.map((pct, digit) => {
          const isSelected = digit === selectedDigit;
          const isHot = hotDigits.has(digit);
          const displayPct = displayPercentages[digit];
          const isPresentTop =
            !!overZeroSnapshot?.totalTicks && digit === overZeroSnapshot.topDigit;
          const isHighest =
            !overZeroSnapshot && digitStats.totalTicks > 0 && displayPct === maxPct;
          const isLowest =
            !overZeroSnapshot && digitStats.totalTicks > 0 && displayPct === minPct;
          const digitMastery = hotDigitSnapshot?.rankedDigits.find(
            (item) => item.digit === digit
          );
          const mastery = digitMastery?.mastery;
          const frequency = digitMastery?.frequency;

          return (
            <div key={digit} className="flex flex-col items-center gap-1 sm:gap-1.5">
              <Button
                variant={isSelected ? 'default' : 'outline'}
                onClick={() => onDigitSelect(digit)}
                className={cn(
                  'w-11 h-11 sm:w-14 sm:h-14 text-base sm:text-xl font-semibold rounded-lg p-0',
                  !isSelected && 'bg-muted/50 border-muted-foreground/20',
                  isHot && !isSelected && 'border-primary/70 bg-primary/10 text-primary',
                  isHot && 'ring-1 ring-emerald-500/60',
                  isPresentTop && !isSelected && 'border-primary bg-primary/10 text-primary ring-2 ring-primary/60',
                )}
              >
                {digit}
              </Button>
              {hotDigitSnapshot ? (
                <span className={cn('text-[9px] font-mono leading-tight text-center sm:text-[10px]', isHot ? 'text-emerald-500 font-semibold' : 'text-muted-foreground')}>
                  {formatPercent(mastery ?? 0, 1, locale)}
                  <span className="block text-muted-foreground">
                    F {formatPercent(frequency ?? 0, 1, locale)}
                  </span>
                </span>
              ) : (
                <span
                  className={cn(
                    'text-xs font-mono',
                    isPresentTop && 'text-primary font-bold',
                    isHighest && 'text-green-500 font-semibold',
                    isLowest && 'text-red-500 font-semibold',
                    !isPresentTop && !isHighest && !isLowest && 'text-muted-foreground'
                  )}
                >
                  {formatPercent(overZeroSnapshot ? displayPct : pct, 1, locale)}
                </span>
              )}
            </div>
          );
        })}
        </div>
      </div>
    </div>
  );
}
