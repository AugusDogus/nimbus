import { useId } from "react";
import { DriveRoot } from "@nimbus/api/drive-root";
import { SettingResetButton } from "@/components/setting-reset-button";
import { Switch } from "@/components/ui/switch";
import {
  ListGrouping,
  type GroupedList,
} from "@/app/drive/files/list-grouping";
import { useFilePreferences } from "@/app/drive/files/use-file-preferences";
import { describeSwitch } from "../settings-section";

/** Each list as the sidebar names it (see `pageTitles`). */
const listNames: Record<GroupedList, string> = {
  files: DriveRoot.label,
  recent: "Recent",
  shared: "Shared",
  starred: "Starred",
};

/** "Recent uses its own setting.", or "Recent and Shared use their own setting." */
function ownSettings(lists: readonly GroupedList[]): string | null {
  const names = lists.map((list) => listNames[list]);
  const last = names.pop();
  if (last === undefined) return null;
  return names.length
    ? `${names.join(", ")} and ${last} use their own setting.`
    : `${last} uses its own setting.`;
}

/** Whether lists are grouped by default; a list's Sort menu can choose for itself. */
export function ListSettings() {
  const { prefs, updatePreferences } = useFilePreferences(true);
  const hint = useId();
  const status = ownSettings(ListGrouping.ownChoices(prefs));
  return (
    <section aria-labelledby={`${hint}-title`} className="space-y-3">
      <h3
        id={`${hint}-title`}
        className="text-balance text-sm font-medium text-muted-foreground"
      >
        Lists
      </h3>
      <div className="space-y-1 rounded-2xl border border-border/60 bg-card/40 px-4 py-4 sm:px-5">
        <div className="flex items-center gap-1">
          <Switch
            ref={describeSwitch(hint)}
            label="Group lists"
            className="-mx-3 w-fit"
            checked={prefs.groupLists}
            onToggle={() =>
              updatePreferences({ groupLists: !prefs.groupLists })
            }
          />
          {!prefs.groupLists && (
            <SettingResetButton
              label="Group lists"
              onReset={() => updatePreferences({ groupLists: true })}
            />
          )}
        </div>
        <p id={hint} className="text-pretty text-sm text-muted-foreground">
          Recent by day, Shared by owner, Starred by folder, and folders by
          type. A list&rsquo;s Sort menu can change this for that list.
        </p>
        {status && (
          <p role="status" className="text-xs text-muted-foreground">
            {status}
          </p>
        )}
      </div>
    </section>
  );
}
