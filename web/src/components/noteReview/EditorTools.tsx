// The row above the review editor's text box: the note type picker and the
// Template button, the same pieces the main editor's note card uses. Both only
// change the open editor; nothing is saved until Save or Save & approve.

import { useState, type MouseEvent } from "react";
import Button from "@mui/material/Button";
import ListItemText from "@mui/material/ListItemText";
import Menu from "@mui/material/Menu";
import MenuItem from "@mui/material/MenuItem";
import Stack from "@mui/material/Stack";
import Tooltip from "@mui/material/Tooltip";
import Typography from "@mui/material/Typography";
import ArrowDropDownIcon from "@mui/icons-material/ArrowDropDown";
import DescriptionOutlinedIcon from "@mui/icons-material/DescriptionOutlined";
import { CatalogPicker } from "../CatalogPicker";
import { ConfirmDialog } from "../ConfirmDialog";
import { useCatalogs } from "../../hooks/useCatalogs";
import { useNoteTemplates } from "../../hooks/useNoteTemplates";
import { shortSupport } from "../../lib/supportReference";

interface Props {
  /** The note type in the editor (rc:// form), or null for none. */
  type: string | null;
  onTypeChange: (next: string | null) => void;
  /** The text in the editor now: a template only asks before replacing text. */
  text: string;
  onApplyTemplate: (body: string) => void;
  disabled: boolean;
}

export function EditorTools({ type, onTypeChange, text, onApplyTemplate, disabled }: Props) {
  const catalogs = useCatalogs();
  const templates = useNoteTemplates();
  const forType = type ? (templates[shortSupport(type)] ?? []) : [];
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [confirmBody, setConfirmBody] = useState<string | null>(null);

  const request = (body: string) => {
    if (text.trim().length > 0) setConfirmBody(body);
    else onApplyTemplate(body);
  };
  const onTemplateClick = (e: MouseEvent<HTMLElement>) => {
    if (forType.length === 1) request(forType[0].body);
    else if (forType.length > 1) setMenuAnchor(e.currentTarget);
  };

  return (
    <Stack direction="row" alignItems="center" spacing={1} sx={{ mb: 0.75, flexWrap: "wrap", rowGap: 0.5 }} data-review-editor-tools="">
      <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
        Note type
      </Typography>
      <CatalogPicker
        value={type}
        options={catalogs.supportReferences}
        freeSolo={false}
        display={(v) => (v ? shortSupport(v) : "+ note type")}
        onChange={(next) => onTypeChange(next)}
      />
      <Tooltip
        title={
          !type
            ? "Pick a note type first"
            : forType.length === 0
              ? `No template for ${shortSupport(type)}`
              : forType.length > 1
                ? "Choose a template"
                : "Fill the box from the template"
        }
      >
        <span>
          <Button
            size="small"
            variant="text"
            onClick={onTemplateClick}
            disabled={disabled || forType.length === 0}
            startIcon={<DescriptionOutlinedIcon sx={{ fontSize: "14px !important" }} />}
            endIcon={forType.length > 1 ? <ArrowDropDownIcon sx={{ fontSize: "16px !important", ml: -0.75 }} /> : undefined}
            sx={{ fontSize: 12, fontWeight: 600, minWidth: 0, py: 0.25, px: 0.75 }}
          >
            Template
          </Button>
        </span>
      </Tooltip>
      <Menu
        anchorEl={menuAnchor}
        open={Boolean(menuAnchor)}
        onClose={() => setMenuAnchor(null)}
        slotProps={{ paper: { sx: { maxWidth: 380 } } }}
      >
        {forType.map((t, i) => (
          <MenuItem
            key={`${t.type}-${i}`}
            onClick={() => {
              setMenuAnchor(null);
              request(t.body);
            }}
            sx={{ whiteSpace: "normal", alignItems: "flex-start" }}
          >
            <ListItemText primary={t.type || "default"} secondary={t.body.length > 90 ? `${t.body.slice(0, 90)}…` : t.body} />
          </MenuItem>
        ))}
      </Menu>
      <ConfirmDialog
        open={confirmBody !== null}
        title="Replace the text with the template?"
        description="The box already has text. The template replaces it. Nothing is saved until you press Save, so Cancel on the editor still brings the old text back."
        confirmLabel="Replace"
        onCancel={() => setConfirmBody(null)}
        onConfirm={() => {
          if (confirmBody !== null) onApplyTemplate(confirmBody);
          setConfirmBody(null);
        }}
      />
    </Stack>
  );
}
