import { SettingsSection, SettingsGroup, SettingsButton, SettingsButtons } from './SettingsLayout.jsx';
import ActionRow from './ActionRow.jsx';
import useGraphStore from '../../store/graphStore.js';
import useReadOnlyUniverse, { selectReadOnlyOpen } from '../../store/readOnlyUniverse.js';
import { READ_ONLY_HINT } from '../canvas/pie/readOnlyButtons.js';
import useFormulaStarter, { count, mb } from '../canvas/formats/formula/bank/useFormulaStarter.js';

/**
 * Settings → Data → Formula Starter: the bank's equations added to this
 * universe as Things of its own, by discipline or all of them. Until they
 * are, New Formula only lists what the universe has, and offers them
 * (formats/formula/bank/formulaStarter.js). Adding again adds only what isn't here.
 */

const dateOf = (iso) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : null;
};

export default function FormulaStarterRows({ onCloseSettings }) {
  const readOnly = useReadOnlyUniverse(selectReadOnlyOpen);
  const {
    bank, disciplines, leftOf, chosen, all, toggle, toggleAll,
    plan, bytes, fit, stopNote, progress, done, error, add,
  } = useFormulaStarter();

  const when = dateOf(bank?.fetchedAt);
  const description = progress
    ? `Adding ${count(progress.done)} of ${count(progress.total)}…`
    : error
      ? error
      : !bank
        ? 'Loading…'
        : chosen.size === 0
          ? 'Choose disciplines above'
          : plan.equations === 0
            ? 'All of those are here already'
            : stopNote
              ? stopNote
              : `${count(plan.equations)} equations and the ${count(plan.concepts)} things they're about, about ${mb(bytes)} MB.`
                + (fit?.verdict === 'warn' ? ` GitHub sync pauses above ${mb(fit.limit)} MB.` : '')
                + (plan.already ? ` ${count(plan.already)} here already, skipped.` : '')
                + " Can't be undone, so the universe is saved first.";

  return (
    <SettingsSection
      title="Formula Starter"
      description={`Equations from Wikidata and MathModDB${when ? `, as of ${when}` : ''}, added to this universe as Things of its own. Adding again skips what's here.`}
    >
      {/* The disciplines and the Add that acts on them are one choice. */}
      <SettingsGroup>
        <SettingsButtons align="start">
          <SettingsButton label="All" active={all} disabled={!bank || !!progress} onClick={toggleAll} style={{ flexShrink: undefined }} />
          {disciplines.map((d) => {
            const left = leftOf(d.id);
            return (
              <SettingsButton
                key={d.id}
                label={`${d.name} ${count(left)}`}
                active={chosen.has(d.id)}
                disabled={!!progress}
                title={left ? `${count(left)} of ${count(d.equations.length)} not here yet` : 'All here already'}
                onClick={() => toggle(d.id)}
                style={{ flexShrink: undefined, opacity: left ? 1 : 0.5 }}
              />
            );
          })}
        </SettingsButtons>
        <ActionRow
          title="Add to This Universe"
          description={readOnly ? READ_ONLY_HINT : description}
          actionLabel="Add"
          confirmLabel={`Add ${count(plan.equations)}?`}
          busy={!!progress}
          busyLabel="Adding…"
          disabled={!bank || plan.equations === 0 || !!stopNote || readOnly}
          onClick={add}
        />
      </SettingsGroup>
      {done?.rootWebId && (
        <ActionRow
          title="Formulas"
          description={`Added ${count(done.added)} equations${done.skipped?.length ? `; ${count(done.skipped.length)} couldn't be built` : ''}`}
          actionLabel="Open"
          onClick={() => {
            useGraphStore.getState().openGraphTabAndBringToTop(done.rootWebId);
            onCloseSettings?.();
          }}
        />
      )}
    </SettingsSection>
  );
}
