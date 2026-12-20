"""The one composer (Claude-first wave 3, WP-C7; DECISION-TREE.md §6): every limit of §6.4 enforced, the owner's folders
kept and extended (never renamed), units whole, people only once confirmed, names safe, patterns scored. Synthetic items."""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))

from afs_worker import composer as C  # noqa: E402


def doc(i, rel='', name=None, **fx):
    return {'id': i, 'family': 'document', 'rel': rel, 'name': name or f'f{i}.pdf', 'facets': fx}


def bank(i, name, month, rel='Downloads'):
    return doc(i, rel, doc_type='finance.statement', doc_title='Statement', doc_type_group='Statements', domain='Finance', entity=name,
               period={'kind': 'statement_period', 'value': month})


class Limits(unittest.TestCase):
    def test_entity_level_needs_three(self):
        items = [bank(i, 'Chase', f'2024-0{i % 9 + 1}') for i in range(4)] + [bank(10, 'Ally', '2024-01')]
        r = C.compile(items, C.HOUSEHOLD)
        self.assertEqual(r['paths'][0], ('Documents', 'Finance', 'Chase'))
        self.assertEqual(r['paths'][10], ('Documents', 'Finance'))   # one Ally statement: no folder of one, no Misc

    def test_year_appears_only_past_25(self):
        items = [bank(i, 'Chase', f'{2019 + i % 4}-0{i % 9 + 1}') for i in range(30)]
        r = C.compile(items, C.HOUSEHOLD)
        self.assertEqual(len(r['paths'][0]), 4)
        self.assertRegex(r['paths'][0][-1], r'^\d{4}$')
        few = [bank(i, 'Chase', f'{2019 + i % 4}-01') for i in range(10)]
        self.assertEqual(C.compile(few, C.HOUSEHOLD)['paths'][0], ('Documents', 'Finance', 'Chase'))

    def test_tax_forms_by_tax_year_always(self):
        items = [doc(i, 'Downloads', doc_type='tax.form', doc_title='W-2', domain='Finance', entity='Acme', filed_under='Taxes', period_always=True,
                     period={'kind': 'tax_year', 'value': str(2020 + i)}) for i in range(3)]
        r = C.compile(items, C.HOUSEHOLD)
        self.assertEqual(r['paths'][0], ('Documents', 'Finance', 'Taxes', '2020'))

    def test_depth_at_most_four_below_the_family(self):
        deep = {'recipe': 'deep', 'top': 'family', 'families': {'document': {'levels': [
            {'facet': 'domain'}, {'facet': 'entity', 'min_group': 1}, {'facet': 'doc_type'}, {'facet': 'person'}, {'facet': 'period', 'granularity': 'month'}]}}}
        items = [doc(i, 'Downloads', domain='Finance', entity='Chase', doc_title='Statement', person='Alex', period={'value': '2024-0' + str(i % 3 + 1)})
                 for i in range(9)]
        r = C.compile(items, deep, profile={'people': [{'label': 'Alex', 'confirm': False}]})
        self.assertTrue(all(len(p) <= 5 for p in r['paths'].values() if p))
        self.assertEqual(r['paths'][0][-1], 'Alex')   # the period (adaptive, the lowest) went first

    def test_names_are_safe_and_collisions_merge(self):
        self.assertEqual(C.clean('a/b: c?'), 'A-b- C-')
        self.assertEqual(C.clean('Taxes 2023', 'keep'), 'Taxes 2023')
        self.assertEqual(C.clean('x' * 100 + '.'), 'X' * 1 + 'x' * 79)
        items = [bank(0, 'CHASE', '2024-01'), bank(1, 'Chase', '2024-02'), bank(2, 'chase', '2024-03')]
        r = C.compile(items, C.HOUSEHOLD)
        self.assertEqual(len({p for p in r['paths'].values()}), 1)

    def test_top_breadth_warning(self):
        items = [doc(i, 'Downloads', domain=f'Area {i % 14}', entity=None) for i in range(60)]
        r = C.compile(items, {'recipe': 'flat', 'top': 'none', 'families': {'document': {'levels': [{'facet': 'domain'}]}}})
        self.assertTrue(any(w['kind'] == 'breadth' for w in r['warnings']))


class OwnerFolders(unittest.TestCase):
    def test_anchor_is_extended_never_renamed(self):
        owner = [doc(i, f'Taxes/{2018 + i}', doc_type='tax.form', doc_title='W-2', doc_type_group='Tax forms', domain='Finance', filed_under='Taxes',
                     period_always=True, period={'kind': 'tax_year', 'value': str(2018 + i)}) for i in range(3)]
        loose = [doc(10, 'Downloads', doc_type='tax.form', doc_title='W-2', doc_type_group='Tax forms', domain='Finance', filed_under='Taxes',
                     period_always=True, period={'kind': 'tax_year', 'value': '2023'})]
        r = C.compile(owner + loose, C.HOUSEHOLD)
        self.assertEqual(r['paths'][10], ('Taxes', '2023'))          # into the owner's Taxes, by year as they file
        self.assertEqual(r['paths'][0], ('Taxes', '2018'))           # stays (its own folder)
        self.assertTrue(any(a['rel'] == 'Taxes' and a['by_period'] for a in r['anchors']))
        self.assertGreaterEqual(r['keep_score'], 0.7)

    def test_mixed_owner_folder_keeps_its_items(self):
        items = [doc(0, 'Stuff from mum', domain='Health'), doc(1, 'Stuff from mum', domain='Finance'), doc(2, 'Stuff from mum', domain='Home'),
                 doc(3, 'Downloads', domain='Health')]
        r = C.compile(items, C.HOUSEHOLD)
        self.assertIsNone(r['paths'][0])                              # an owner folder that isn't an anchor: stays
        replace = C.compile(items, {**C.HOUSEHOLD, 'existing': {'mode': 'replace'}})
        self.assertIn(0, replace['high_impact'])                       # moving out of an owner folder is high impact

    def test_units_are_never_entered(self):
        items = [{'id': 1, 'family': 'code', 'rel': 'old/laptop', 'name': 'tasks-app', 'unit': True, 'facets': {'unit': 'tasks-app'}}]
        self.assertIsNone(C.compile(items, C.HOUSEHOLD)['paths'][1])
        whole = C.compile(items, {**C.HOUSEHOLD, 'units': {'move_whole': 'yes'}, 'existing': {'mode': 'replace'}})
        self.assertEqual(whole['paths'][1], ('code', 'tasks-app'))   # the library's lower case; the unit's own name


class People(unittest.TestCase):
    def test_only_confirmed_people_name_folders(self):
        items = [doc(i, 'Downloads', domain='Health', person='Maya Rivera', doc_title='Lab report') for i in range(4)]
        unconfirmed = C.compile(items, C.PERSON_FIRST, profile={'people': [{'label': 'Maya', 'confirm': True}]})
        self.assertNotIn('Maya', unconfirmed['paths'][0])
        confirmed = C.compile(items, C.PERSON_FIRST, profile={'people': [{'label': 'Maya', 'confirm': False}]})
        self.assertEqual(confirmed['paths'][0][:3], ('Documents', 'Family', 'Maya'))


class Patterns(unittest.TestCase):
    def test_patterns_and_proposal(self):
        items = [bank(i, ['Chase', 'Ally', 'Fidelity'][i % 3], '2024-01') for i in range(30)]
        items += [doc(100 + i, 'Downloads', domain='Health', person=['Maya', 'Sam', 'Alex'][i % 3]) for i in range(12)]
        pats = C.patterns(items)
        self.assertEqual(len(pats), 15)
        p4 = next(p for p in pats if p['id'] == 'P4')
        self.assertGreater(p4['fit'], 0.5)
        prop = C.propose(items)
        self.assertEqual(len(prop['recipes']), 4)
        self.assertTrue(prop['recipes'][0]['default'])
        self.assertTrue(all(r['samples'] for r in prop['recipes']))


class OrganizationModel(unittest.TestCase):
    """docs/organization-model.md: a person's own records under the person, shared ones by area; one Inbox for the
    uncertain; '<date> <What> - <issuer> - <Person>' names that leave out what the folders say."""
    PEOPLE = {'people': [{'label': 'Maya', 'confirm': False}, {'label': 'Sam', 'confirm': False}, {'label': 'Robin', 'confirm': True}]}

    def lab(self, i, who):
        return doc(i, 'Downloads', doc_type='health.lab_report', doc_title='Lab report', domain='Health', person=who, entity='Kaiser',
                   period={'kind': 'issue', 'value': '2024-02', 'date': '2024-02-11', 'conf': 0.85}, conf=0.97)

    def test_personal_under_the_person_shared_by_area(self):
        items = [self.lab(i, 'Maya Rivera') for i in range(3)] + [self.lab(10 + i, 'Sam Rivera') for i in range(3)]
        items += [bank(20 + i, 'Chase', f'2024-0{i + 1}') for i in range(3)]
        r = C.compile(items, C.OWNER_FIRST, profile=self.PEOPLE)
        self.assertEqual(r['paths'][0], ('Documents', 'Maya', 'Health', 'Lab reports'))
        self.assertEqual(r['paths'][10][:3], ('Documents', 'Sam', 'Health'))
        self.assertEqual(r['paths'][20], ('Documents', 'Finance', 'Statements'))   # shared: no person level
        # an unconfirmed person never names a folder: whose record it is isn't known, so it waits in the Inbox (owner unknown)
        robin = C.compile([self.lab(30 + i, 'Robin Rivera') for i in range(3)], C.OWNER_FIRST, profile=self.PEOPLE)
        self.assertEqual(robin['paths'][30], ('Documents', 'Inbox'))
        # with nobody confirmed at all, the records are filed by area
        self.assertEqual(C.compile([self.lab(30 + i, 'Robin') for i in range(3)], C.OWNER_FIRST)['paths'][30][:2], ('Documents', 'Health'))

    def test_uncertain_goes_to_the_inbox_never_a_guess(self):
        shaky = doc(1, 'Downloads', doc_type='finance.receipt', doc_title='Receipt', domain='Finance', conf=0.55)
        blank = doc(2, '', name='scan0001.pdf')
        filed = doc(3, 'Taxes', conf=0.4)   # in a folder the owner made: never pulled out to the Inbox
        r = C.compile([shaky, blank, filed], C.HOUSEHOLD)
        self.assertEqual(r['paths'][1], ('Documents', 'Inbox'))
        self.assertEqual(r['paths'][2], ('Documents', 'Inbox'))
        self.assertIsNone(r['paths'][3])
        self.assertEqual(r['inbox'], [1, 2])
        self.assertNotIn(1, r['names'])   # nothing renamed from a guess
        three = [shaky] + [doc(10 + i, 'Downloads', doc_type='finance.receipt', doc_title='Receipt', domain='Finance', conf=0.55) for i in range(2)]
        no_inbox = C.compile(three, {k: v for k, v in C.HOUSEHOLD.items() if k != 'uncertain'})
        self.assertEqual(no_inbox['paths'][1], ('Documents', 'Finance'))

    def test_names_say_what_the_folders_dont(self):
        items = [self.lab(i, 'Maya Rivera') for i in range(3)]
        items[0]['name'] = 'Scan_0001.PDF'
        shared = C.compile(items, C.HOUSEHOLD, profile=self.PEOPLE)
        # Documents/Health/Kaiser: the issuer is the folder, the person is not; three copies of one name are numbered
        self.assertEqual(shared['paths'][0], ('Documents', 'Health', 'Kaiser'))
        self.assertEqual(shared['names'][0], '2024-02-11 Lab report - Maya.pdf')
        self.assertEqual(shared['names'][2], '2024-02-11 Lab report - Maya (3).pdf')
        for it in items:
            it['name'] = 'Epson_0518202418' + str(it['id']) + '.pdf'   # the pages of one scan
        pages = C.compile(items, C.HOUSEHOLD, profile=self.PEOPLE)
        self.assertEqual([pages['names'][i] for i in range(3)], [f'2024-02-11 Lab report - Maya - Page 0{i}.pdf' for i in (1, 2, 3)])
        own = C.compile(items[:1], C.OWNER_FIRST, profile=self.PEOPLE)
        self.assertEqual(own['names'][0], '2024-02-11 Lab report - Kaiser.pdf')   # under Maya/: no " - Maya"
        stranger = C.compile([self.lab(5, 'Robin Rivera')], C.HOUSEHOLD, profile=self.PEOPLE)
        self.assertNotIn('Robin', stranger['names'][5])                           # unconfirmed: never in a name

    def test_tax_forms_and_identity(self):
        w2 = doc(1, 'Downloads', doc_type='tax.form', doc_title='Tax form', name_title='W-2', domain='Finance', entity='Acme', filed_under='Taxes',
                 period_always=True, period={'kind': 'tax_year', 'value': '2023', 'conf': 0.97}, conf=0.97)
        pp = doc(2, 'Downloads', doc_type='identity.passport', doc_title='Passport', domain='Identity & legal', person='Maya',
                 period={'kind': 'issue', 'value': '1990-05', 'date': '1990-05-01', 'conf': 0.85}, conf=0.97)
        r = C.compile([w2, pp], C.OWNER_FIRST, profile=self.PEOPLE)
        self.assertEqual(r['paths'][1], ('Documents', 'Finance', 'Taxes', '2023'))   # one form is enough for Taxes, by tax year
        self.assertEqual(r['names'][1], '2023 W-2 - Acme.pdf')
        self.assertEqual(r['paths'][2], ('Documents', 'Maya', 'Identity & legal'))
        self.assertEqual(r['names'][2], 'Passport.pdf')   # no date (a birth date is not an issue date), the person is the folder

    def test_owner_first_leads_once_people_are_confirmed(self):
        items = [self.lab(i, ['Maya', 'Sam'][i % 2]) for i in range(20)] + [bank(100 + i, 'Chase', '2024-01') for i in range(5)]
        prop = C.propose(items, self.PEOPLE)
        self.assertEqual(prop['recipes'][0]['id'], 'owner-first-v1')
        self.assertNotEqual(C.propose(items)['recipes'][0]['id'], 'owner-first-v1')   # nobody confirmed: not first


class Naming(unittest.TestCase):
    def test_generic_names(self):
        from afs_worker import naming as N
        for g in ('Scan_0001.pdf', 'Epson_05182024181810.pdf', 'attachment 4.pdf', 'IMG_1234.JPG', 'document (1).pdf',
                  '6303adf3-67ee-4c01-8c6f-c3aa89c5aa25.pdf', '537638125_Sep2015.pdf', '20240101.pdf', 'Scanned_20260621-2055.pdf'):
            self.assertTrue(N.is_generic(g), g)
        for k in ('Lease addendum.pdf', 'Offer letter - Acme.pdf', 'Final transcript.pdf'):
            self.assertFalse(N.is_generic(k), k)

    def test_dates_are_as_precise_as_the_document(self):
        from afs_worker import naming as N
        self.assertEqual(N.date_label({'kind': 'issue', 'value': '2024-03', 'date': '2024-03-09', 'conf': 0.85}), '2024-03-09')
        self.assertEqual(N.date_label({'kind': 'issue', 'value': '2024-03', 'conf': 0.85}), '2024-03')
        self.assertEqual(N.date_label({'kind': 'tax_year', 'value': '2023–24', 'conf': 0.95}), '2023–24')
        self.assertIsNone(N.date_label({'kind': 'file_time', 'value': '2024-03', 'conf': 0.4}))   # a file's time is not a document date

    def test_safe_names_keep_the_extension(self):
        from afs_worker import naming as N
        self.assertEqual(N.file_name('Bill: water/sewer', '.PDF', '2024-01-02', 'City'), '2024-01-02 Bill- water-sewer - City.pdf')
        self.assertEqual(N.file_name('Statement', 'pdf', detail='Chase', path_says=('Finance', 'Chase')), 'Statement.pdf')
        self.assertIsNone(N.file_name('', 'pdf'))
        self.assertTrue(N.keeps_extension('/a/bill.pdf', '/b/2024 Bill.PDF'))
        self.assertFalse(N.keeps_extension('/a/bill.pdf', '/b/Receipts/Medical'))
        self.assertEqual(N.number_siblings({1: 'a.pdf', 2: 'A.pdf', 3: 'b.pdf'}), {1: 'a.pdf', 2: 'A (2).pdf', 3: 'b.pdf'})
        self.assertEqual(N.number_siblings({1: 'Passport.pdf', 2: 'Passport.pdf'}, pages={1, 2}), {1: 'Passport - Page 01.pdf', 2: 'Passport - Page 02.pdf'})
        self.assertEqual(N.copy_numbered('Lease - Elm St.pdf', 2), 'Lease - Elm St (2).pdf')

    def test_one_folder_per_meaning(self):
        # the owner's Medical beside a new Health: the owner's spelling wins (Identification beside Identity, Employment beside Work)
        owned = [doc(i, 'Documents/Medical', domain='Health', doc_type='health.lab_report', doc_title='Lab report') for i in range(2)]
        new = [doc(10 + i, 'Downloads', domain='Health', doc_type='health.prescription', doc_title='Prescription', conf=0.97) for i in range(3)]
        r = C.compile(owned + new, C.HOUSEHOLD)
        self.assertEqual(r['paths'][10][:2], ('Documents', 'Medical'))


if __name__ == '__main__':
    unittest.main()
