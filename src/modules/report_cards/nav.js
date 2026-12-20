const reportCardsNav = [
    {
        label: 'Record Scores',
        path: '/pages/record-scores.html',
        roles: ['admin', 'teacher'],
        permissions: ['report_cards.view_dashboard'],
        section: 'Academic Life',
        icon: 'record_scores'
    },
    {
        label: 'Report Cards',
        path: '/pages/report-cards.html',
        roles: ['admin', 'teacher'],
        permissions: ['report_cards.view_dashboard'],
        section: 'Academic Life'
    },
    {
        label: 'My Report Card',
        path: '/pages/student-report-card.html',
        roles: ['student'],
        permissions: ['report_cards.view_own'],
        section: 'Academic Life'
    }
];

export default reportCardsNav;
