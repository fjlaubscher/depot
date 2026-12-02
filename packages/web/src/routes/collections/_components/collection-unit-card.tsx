import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { MouseEvent } from 'react';
import { useNavigate } from '@/lib/navigation';
import { Copy, Maximize2, Minimize2, Trash2 } from 'lucide-react';
import type { depot } from '@depot/core';

import { IconButton } from '@/components/ui';
import { RosterUnitCardCompact, RosterUnitProfilePanel } from '@/components/shared/roster';

interface CollectionUnitCardProps {
  unit: depot.RosterUnit;
  collectionId: string;
  onRemove: (unitId: string) => void;
  onDuplicate: (unit: depot.RosterUnit) => void;
  readOnly?: boolean;
  state?: depot.CollectionUnitState;
  dataTestId?: string;
}

const CollectionUnitCard: React.FC<CollectionUnitCardProps> = ({
  unit,
  collectionId,
  onRemove,
  onDuplicate,
  readOnly = false,
  state,
  dataTestId
}) => {
  const { t } = useTranslation(['collections', 'rosters']);
  const navigate = useNavigate();
  const [isExpanded, setIsExpanded] = useState(false);

  const handleCardClick = () => {
    navigate(`/collections/${collectionId}/units/${unit.id}/edit`);
  };

  const handleToggleExpand = (event: MouseEvent) => {
    event.stopPropagation();
    setIsExpanded((previous) => !previous);
  };

  const actions = (
    <div className="flex items-center gap-2">
      <IconButton
        onClick={(event) => {
          event.stopPropagation();
          onDuplicate(unit);
        }}
        disabled={readOnly}
        aria-label={t('units.duplicate', { ns: 'rosters' })}
        variant="ghost"
        size="sm"
        className="text-info-fg hover:bg-info-surface"
      >
        <Copy size={16} />
      </IconButton>
      <IconButton
        onClick={(event) => {
          event.stopPropagation();
          onRemove(unit.id);
        }}
        disabled={readOnly}
        aria-label={t('units.remove')}
        variant="ghost"
        size="sm"
        className="text-danger-fg hover:bg-danger-surface"
      >
        <Trash2 size={16} />
      </IconButton>
      <IconButton
        onClick={handleToggleExpand}
        aria-label={t(isExpanded ? 'units.collapse' : 'units.expand')}
        variant="ghost"
        size="sm"
        className="text-subtle hover:text-foreground"
        data-testid="collection-unit-toggle-details"
      >
        {isExpanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
      </IconButton>
    </div>
  );

  return (
    <RosterUnitCardCompact
      id={`collection-unit-${unit.id}`}
      unit={unit}
      actions={actions}
      onClick={readOnly ? undefined : handleCardClick}
      state={state}
      dataTestId={dataTestId}
      showWargearSummary={!isExpanded}
    >
      {isExpanded ? (
        <div
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          <RosterUnitProfilePanel unit={unit} abilitiesTestId="collection-unit-abilities" />
        </div>
      ) : null}
    </RosterUnitCardCompact>
  );
};

export default CollectionUnitCard;
